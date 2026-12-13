import { api, BotApiError } from './telegram.js';
import { db } from './db.js';
import { config } from './config.js';

export const MUTE_SECONDS = config.muteSeconds;
const ERROR_NOTICE_COOLDOWN = 600; // seconds, one notice per group
const ADMIN_CACHE_MS = 60 * 1000;

export const ANONYMOUS_ADMIN_ID = 1087968824;
export const TELEGRAM_SERVICE_ID = 777000;

export const DELETE_BUTTON = { text: '🗑 Delete', callback_data: 'nsfw:del' };

export const LOCKED_PERMISSIONS = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
  can_manage_topics: false
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function shortError(error, max = 150) {
  let s = String(error?.description || error?.message || error);

  s = s.replace(/sk-[A-Za-z0-9_\-*.]+/g, '[redacted]');
  if (config.botToken) s = s.split(config.botToken).join('[token]');

  return s.slice(0, max);
}

export function displayName(user) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(' ') || 'Unknown';
}

export function mention(user) {
  if (!user?.id) return 'Unknown';

  const link = `<a href="tg://user?id=${user.id}">${esc(displayName(user))}</a>`;
  const username = user.username ? ` (@${esc(user.username)})` : '';

  return link + username;
}

export function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function buildKeyboard(rows, noDelete) {
  const keyboard = Array.isArray(rows) ? rows.slice() : [];
  if (!noDelete) keyboard.push([DELETE_BUTTON]);
  return { inline_keyboard: keyboard };
}

export async function sendQuote(chatId, inner, rows = [], opts = {}) {
  try {
    return await api.sendMessage({
      chat_id: chatId,
      text: `<blockquote>${inner}</blockquote>`,
      parse_mode: 'HTML',
      reply_markup: buildKeyboard(rows, opts.noDelete === true)
    });
  } catch (e) {
    console.error('sendQuote failed:', shortError(e));
    return null;
  }
}

export async function editQuote(message, inner, rows = [], opts = {}) {
  if (!message?.chat?.id || !message?.message_id) return false;

  try {
    await api.editMessageText({
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: `<blockquote>${inner}</blockquote>`,
      parse_mode: 'HTML',
      reply_markup: buildKeyboard(rows, opts.noDelete === true)
    });
    return true;
  } catch (e) {
    console.error('editQuote failed:', shortError(e));
  }

  try {
    await api.editMessageReplyMarkup({
      chat_id: message.chat.id,
      message_id: message.message_id,
      reply_markup: buildKeyboard([], opts.noDelete === true)
    });
  } catch (e) {
    console.error('editMessageReplyMarkup failed:', shortError(e));
  }

  return false;
}

/**
 * Deletes a message.
 * Returns { deleted, gone, error }.  gone = it was already deleted (duplicate update).
 */
export async function deleteMessageSafe(chatId, messageId) {
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
    return { deleted: true, gone: false, error: null };
  } catch (e) {
    if (e instanceof BotApiError && e.code === 400 && /not found/i.test(e.description || '')) {
      return { deleted: false, gone: true, error: null };
    }
    return { deleted: false, gone: false, error: shortError(e) };
  }
}

// ---------- admin helpers ----------

export async function isGroupOwner(chatId, userId) {
  try {
    const member = await api.getChatMember({ chat_id: chatId, user_id: userId });
    return member?.status === 'creator';
  } catch (e) {
    console.error('getChatMember failed:', shortError(e));
    return false;
  }
}

const adminCache = new Map();

export async function isGroupAdmin(chatId, userId, { fresh = false } = {}) {
  const key = `${chatId}:${userId}`;
  const hit = adminCache.get(key);

  if (!fresh && hit && Date.now() - hit.t < ADMIN_CACHE_MS) return hit.v;

  try {
    const m = await api.getChatMember({ chat_id: chatId, user_id: userId });
    const v = ['administrator', 'creator'].includes(m?.status);
    adminCache.set(key, { v, t: Date.now() });
    return v;
  } catch (e) {
    console.error('isGroupAdmin failed:', shortError(e));
    return false;
  }
}

/** Anonymous admins post as the group itself (sender_chat.id === chat.id). */
export function isAnonymousAdminMessage(message) {
  return Boolean(message?.sender_chat && message.sender_chat.id === message.chat?.id);
}

export function isBotOwner(id) {
  return config.ownerId !== 0 && Number(id) === config.ownerId;
}

/** Group admin, anonymous admin or the bot owner. */
export async function isAdminMessage(message) {
  if (isAnonymousAdminMessage(message)) return true;
  const user = message?.from;
  if (!user) return false;
  if (isBotOwner(user.id)) return true;
  return isGroupAdmin(message.chat.id, user.id);
}

// ---------- error notices (max one per group every 10 minutes) ----------

export function allowErrorNotice(chatId) {
  const now = Math.floor(Date.now() / 1000);

  try {
    const row = db.get('SELECT last FROM error_notice WHERE chat_id = ?', chatId);
    if (row && now - Number(row.last) < ERROR_NOTICE_COOLDOWN) return false;

    db.run(
      `INSERT INTO error_notice (chat_id, last) VALUES (?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET last = excluded.last`,
      chatId,
      now
    );
  } catch (e) {
    console.error('allowErrorNotice failed:', shortError(e));
  }

  return true;
}

export async function reportError(chatId, title, detail) {
  if (!allowErrorNotice(chatId)) return;
  await sendQuote(chatId, `⚠️ <b>${esc(title)}</b>\n${esc(detail)}`);
}
