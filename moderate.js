import { config } from './config.js';
import { api } from './telegram.js';
import { claim, chatSettings, ensureChat } from './db.js';
import { moderate, isSexualContent, getFlaggedCategories, ModerationError } from './openai.js';
import { scanSource } from './scan.js';
import { punishNsfw } from './punish.js';
import { moderateLocation } from './location.js';
import { moderateRules } from './rules.js';
import {
  esc,
  mention,
  shortError,
  sendQuote,
  reportError,
  deleteMessageSafe,
  ANONYMOUS_ADMIN_ID
} from './util.js';

const MAX_PHOTO_SIDE = 1280;

export function pickPhoto(photos) {
  let best = null;

  for (const p of photos) {
    if (!p?.file_id) continue;
    const side = Math.max(p.width || 0, p.height || 0);
    if (side <= MAX_PHOTO_SIDE) best = p;
  }

  return best || photos[photos.length - 1];
}

const thumbOf = (obj) => (obj?.thumbnail || obj?.thumb || null)?.file_id || null;

function fileSource(label, obj, maxFrames = config.maxFrames) {
  return {
    label,
    uniqueId: obj.file_unique_id || null,
    fileId: obj.file_id || null,
    thumbId: thumbOf(obj),
    maxFrames
  };
}

export function stickerSource(sticker, asEmoji = false) {
  const type = sticker.is_video ? 'video sticker' : sticker.is_animated ? 'animated sticker' : 'sticker';
  const label = asEmoji ? `custom emoji (${type === 'sticker' ? 'static' : type.split(' ')[0]})` : type;
  return fileSource(label, sticker, asEmoji ? config.emojiFrames : config.maxFrames);
}

/** Everything in the message that has to be looked at (the real file, plus a preview as fallback). */
export function sourcesFromMessage(message) {
  const out = [];

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const p = pickPhoto(message.photo);
    if (p?.file_id) out.push({ label: 'photo', uniqueId: p.file_unique_id, fileId: p.file_id, thumbId: null, maxFrames: 1 });
  }

  if (message.sticker) out.push(stickerSource(message.sticker));

  if (message.animation) out.push(fileSource('gif', message.animation));

  if (message.video) {
    out.push(fileSource('video', message.video));

    // Bot API 9+: optional cover image of the video
    if (Array.isArray(message.video.cover) && message.video.cover.length > 0) {
      const c = pickPhoto(message.video.cover);
      if (c?.file_id) {
        out.push({ label: 'video cover', uniqueId: c.file_unique_id, fileId: c.file_id, thumbId: null, maxFrames: 1 });
      }
    }
  }

  if (message.video_note) out.push(fileSource('video note', message.video_note));

  if (message.document && !message.animation) {
    const mime = String(message.document.mime_type || '').toLowerCase();
    if (mime.startsWith('video/')) out.push(fileSource('video file', message.document));
    else if (mime.startsWith('image/')) out.push(fileSource('image file', message.document));
  }

  return out;
}

function customEmojiIds(message) {
  const entities = [...(message.entities || []), ...(message.caption_entities || [])];
  const ids = new Set();

  for (const e of entities) {
    if (e.type === 'custom_emoji' && e.custom_emoji_id) ids.add(e.custom_emoji_id);
  }

  return [...ids].slice(0, 20);
}

async function emojiSources(message, notes) {
  const ids = customEmojiIds(message);
  if (ids.length === 0) return [];

  try {
    const list = await api.getCustomEmojiStickers({ custom_emoji_ids: ids });
    const seen = new Set();
    const out = [];

    for (const s of list || []) {
      if (!s?.file_unique_id || seen.has(s.file_unique_id)) continue;
      seen.add(s.file_unique_id);
      out.push(stickerSource(s, true));
      if (out.length >= config.maxEmojiScan) break;
    }

    return out;
  } catch (e) {
    notes.push({ label: 'custom emoji', status: 'unchecked', reason: shortError(e, 80) });
    return [];
  }
}

function senderText(message) {
  const user = message.from;
  return user && user.id !== ANONYMOUS_ADMIN_ID && !message.sender_chat
    ? mention(user)
    : esc(message.sender_chat?.title || 'Anonymous admin');
}

async function handleUnverified(message, notes) {
  const chat = message.chat;

  const list = notes
    .map(
      (n) =>
        `${n.label}: ${n.status === 'unchecked' ? 'not scanned' : 'preview frame only'}` +
        (n.reason ? ` (${n.reason})` : '')
    )
    .join('; ');

  if (config.strictMode) {
    const del = await deleteMessageSafe(chat.id, message.message_id);
    if (del.gone) return;

    await sendQuote(
      chat.id,
      '🛑 <b>Media removed (strict mode)</b>\n' +
        `User: ${senderText(message)}\n` +
        'Reason: it could not be fully verified.\n' +
        esc(list) +
        (del.deleted ? '' : `\n\nDelete error: ${esc(del.error)}`)
    );
    return;
  }

  const hasUnchecked = notes.some((n) => n.status === 'unchecked');
  if (hasUnchecked || config.notifyPartial) {
    await reportError(chat.id, 'Media could not be fully checked', list);
  }
}

/**
 * Full moderation pipeline for one group message.
 * Used for both new messages and edited messages (edited = true).
 */
export async function moderateMessage(message, { edited = false } = {}) {
  const chat = message?.chat;
  if (!chat?.id || !message.message_id) return;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;

  ensureChat(chat);

  const settings = chatSettings(chat.id);
  if (!settings.enabled) return; // switched off with /stop

  // never process the same message (or the same edit) twice
  const key = edited
    ? `e:${chat.id}:${message.message_id}:${message.edit_date || 0}`
    : `m:${chat.id}:${message.message_id}`;
  if (!claim(key, 3600)) return;

  // 1) locations and live locations
  if (await moderateLocation(message, { edited, settings })) return;

  const user = message.from;
  if (!user) return;
  if (user.is_bot && user.id !== ANONYMOUS_ADMIN_ID && !message.sender_chat) return;

  // 2) links and mentions
  if (await moderateRules(message, { edited, settings })) return;

  // 3) NSFW: text, photo, sticker, GIF, video, video note, custom emoji
  const suffix = edited ? ' (edited)' : '';
  const notes = [];

  try {
    const text = String(message.text || message.caption || '').trim();

    if (text) {
      const result = await moderate({ text });
      if (isSexualContent(result)) {
        await punishNsfw({
          message,
          user,
          kind: (message.text ? 'text' : 'caption') + suffix,
          category: getFlaggedCategories(result).join(', ') || 'sexual'
        });
        return;
      }
    }

    const sources = [...sourcesFromMessage(message), ...(await emojiSources(message, notes))];

    for (const src of sources) {
      const verdict = await scanSource(src);

      if (verdict.status === 'flagged') {
        await punishNsfw({ message, user, kind: src.label + suffix, category: verdict.category });
        return;
      }

      if (verdict.status === 'unchecked' || verdict.partial) {
        notes.push({ label: src.label, status: verdict.status, reason: verdict.reason });
      }
    }
  } catch (e) {
    if (e instanceof ModerationError) {
      console.error('Moderation failed:', shortError(e));
      await reportError(
        chat.id,
        'Moderation check failed',
        `The message was not deleted. Reason: ${shortError(e)}`
      );
      return;
    }
    throw e;
  }

  if (notes.length > 0) await handleUnverified(message, notes);
}
