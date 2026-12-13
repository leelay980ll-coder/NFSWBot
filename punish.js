import { api } from './telegram.js';
import { db } from './db.js';
import {
  esc,
  mention,
  shortError,
  sendQuote,
  generateId,
  deleteMessageSafe,
  LOCKED_PERMISSIONS,
  MUTE_SECONDS,
  ANONYMOUS_ADMIN_ID,
  TELEGRAM_SERVICE_ID
} from './util.js';

/**
 * Deletes an NSFW message, mutes the sender for 24 h and posts a warning
 * with Unmute / Ban buttons for the group owner.
 */
export async function punishNsfw({ message, user, kind, category }) {
  const chat = message.chat;

  // 1) delete (admins and owners are NOT exempt)
  const del = await deleteMessageSafe(chat.id, message.message_id);
  if (del.gone) return; // already deleted: duplicate update, do not warn twice

  // 2) mute for 24 hours (not possible for anonymous admins, channels or admins/owner)
  const canTryMute =
    !message.sender_chat &&
    user.id !== ANONYMOUS_ADMIN_ID &&
    user.id !== TELEGRAM_SERVICE_ID;

  let muted = false;
  let muteError = null;

  if (canTryMute) {
    try {
      await api.restrictChatMember({
        chat_id: chat.id,
        user_id: user.id,
        permissions: LOCKED_PERMISSIONS,
        until_date: Math.floor(Date.now() / 1000) + MUTE_SECONDS
      });
      muted = true;
    } catch (e) {
      muteError = shortError(e);
    }
  } else {
    muteError = 'sender is an anonymous admin or a channel';
  }

  // 3) store the request so the group owner can Unmute / Ban safely
  const requestId = generateId();
  let rowSaved = false;

  if (muted) {
    try {
      db.run(
        `INSERT INTO nsfw_requests (id, chat_id, user_id, category, status)
         VALUES (?, ?, ?, ?, 'muted')`,
        requestId,
        chat.id,
        user.id,
        category
      );
      rowSaved = true;
    } catch (e) {
      console.error('DB insert failed:', shortError(e));
    }
  }

  // 4) warning in the group
  const sender = canTryMute
    ? mention(user)
    : esc(message.sender_chat?.title || 'Anonymous admin');

  const hours = Math.round(MUTE_SECONDS / 3600);
  const muteText = MUTE_SECONDS % 3600 === 0 ? `${hours} hours` : `${Math.round(MUTE_SECONDS / 60)} minutes`;

  let body =
    '⚠️ <b>NSFW content removed</b>\n' +
    `User: ${sender}\n` +
    (canTryMute ? `ID: <code>${user.id}</code>\n` : '') +
    `Type: ${esc(kind)}\n` +
    `Category: <code>${esc(category)}</code>\n` +
    `Message: ${del.deleted ? 'deleted' : 'could not be deleted'}\n` +
    `Mute: ${muted ? muteText : `not applied (${esc(muteError)})`}`;

  if (!del.deleted) {
    body +=
      `\n\nDelete error: ${esc(del.error)}\n` +
      'Give the bot the <b>Delete messages</b> admin permission.';
  }

  if (!muted && canTryMute) {
    body +=
      '\n\nThe bot needs the <b>Ban users</b> admin permission. ' +
      'Admins and the group owner cannot be muted by a bot.';
  }

  const rows =
    muted && rowSaved
      ? [[
          { text: '🔓 Unmute', callback_data: `nsfw:unmute:${requestId}` },
          { text: '🚫 Ban', callback_data: `nsfw:ban:${requestId}` }
        ]]
      : [];

  const sent = await sendQuote(chat.id, body, rows);

  if (sent?.message_id && rowSaved) {
    try {
      db.run(
        'UPDATE nsfw_requests SET owner_message_id = ? WHERE id = ?',
        sent.message_id,
        requestId
      );
    } catch (e) {
      console.error('Could not store warning message id:', shortError(e));
    }
  }
}
