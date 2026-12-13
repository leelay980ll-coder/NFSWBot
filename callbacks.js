import { api } from './telegram.js';
import { db } from './db.js';
import {
  esc,
  shortError,
  editQuote,
  isGroupOwner,
  isGroupAdmin,
  isBotOwner
} from './util.js';

const ID_PATTERN = /^[a-z0-9]{6,32}$/;

const ACTIONS = {
  unmute:  { from: 'muted',   to: 'unmuted',  restore: true,  result: '🔓 Unmuted by the group owner.' },
  ban:     { from: 'muted',   to: 'banned',   restore: false, result: '🚫 Banned by the group owner.' },
  approve: { from: 'pending', to: 'approved', restore: true,  result: '✅ Approved by the group owner. Permissions restored.' },
  reject:  { from: 'pending', to: 'rejected', restore: false, result: '⛔ Rejected by the group owner. Member banned.' }
};

async function answer(callbackId, text, alert = false) {
  try {
    await api.answerCallbackQuery({
      callback_query_id: callbackId,
      text: String(text).slice(0, 190),
      show_alert: alert
    });
  } catch (e) {
    console.error('answerCallbackQuery failed:', shortError(e));
  }
}

function setStatus(requestId, from, to) {
  return db.run('UPDATE nsfw_requests SET status = ? WHERE id = ? AND status = ?', to, requestId, from);
}

export async function handleCallback(callback_query) {
  const callbackId = callback_query?.id;
  if (!callbackId) return;

  const data = String(callback_query?.data || '');

  // Not one of our buttons
  if (!data.startsWith('nsfw:')) return;

  const msg = callback_query.message;
  const chatId = msg?.chat?.id;
  const fromId = callback_query.from?.id;

  if (!chatId || !msg?.message_id || !fromId) {
    await answer(callbackId, 'This button is no longer valid.', true);
    return;
  }

  const isPrivate = msg.chat.type === 'private';
  const parts = data.split(':');

  // ---------- Delete button (any group admin or the bot owner) ----------
  if (data === 'nsfw:del') {
    if (!isPrivate && !isBotOwner(fromId) && !(await isGroupAdmin(chatId, fromId))) {
      await answer(callbackId, 'Only group admins can use this button.', true);
      return;
    }

    try {
      await api.deleteMessage({ chat_id: chatId, message_id: msg.message_id });
      await answer(callbackId, 'Deleted.');
    } catch (e) {
      await answer(callbackId, `Could not delete: ${shortError(e, 120)}`, true);
    }
    return;
  }

  // ---------- Decision buttons ----------
  if (
    parts.length !== 3 ||
    !Object.prototype.hasOwnProperty.call(ACTIONS, parts[1]) ||
    !ID_PATTERN.test(parts[2])
  ) {
    await answer(callbackId, 'Invalid or expired request.', true);
    return;
  }

  if (isPrivate) {
    await answer(callbackId, 'Invalid request.', true);
    return;
  }

  // Only the group owner of THIS group (or the bot owner) can press
  if (!isBotOwner(fromId) && !(await isGroupOwner(chatId, fromId))) {
    await answer(callbackId, 'Only the group owner can use these buttons.', true);
    return;
  }

  const requestId = parts[2];
  const action = ACTIONS[parts[1]];

  let row;
  try {
    row = db.get('SELECT * FROM nsfw_requests WHERE id = ?', requestId);
  } catch (e) {
    await answer(callbackId, 'Database error. Try again later.', true);
    return;
  }

  if (!row) {
    await answer(callbackId, 'Request not found or expired.', true);
    await editQuote(msg, esc(msg.text || ''), []);
    return;
  }

  const targetChatId = Number(row.chat_id);
  const targetUserId = Number(row.user_id);

  // The request must belong to this exact group and this exact message
  if (
    targetChatId !== Number(chatId) ||
    !Number.isSafeInteger(targetUserId) ||
    (row.owner_message_id && Number(row.owner_message_id) !== Number(msg.message_id))
  ) {
    await answer(callbackId, 'Invalid request.', true);
    return;
  }

  if (row.status !== action.from) {
    if (row.status === 'processing') {
      await answer(callbackId, 'Already being processed.', true);
    } else {
      await answer(callbackId, `Already handled (${row.status}).`, true);
      await editQuote(msg, esc(msg.text || ''), []);
    }
    return;
  }

  // Claim the request so duplicate presses cannot run twice
  try {
    const claim = setStatus(requestId, action.from, 'processing');
    if (claim.changes !== 1) {
      await answer(callbackId, 'Already handled.', true);
      return;
    }
  } catch (e) {
    await answer(callbackId, 'Database error. Try again later.', true);
    return;
  }

  // Telegram action
  try {
    if (action.restore) {
      const chat = await api.getChat({ chat_id: targetChatId });

      if (!chat?.permissions) throw new Error('Group default permissions are not available.');

      await api.restrictChatMember({
        chat_id: targetChatId,
        user_id: targetUserId,
        permissions: chat.permissions
      });
    } else {
      await api.banChatMember({ chat_id: targetChatId, user_id: targetUserId });
    }
  } catch (error) {
    try {
      setStatus(requestId, 'processing', action.from);
    } catch (e) {
      console.error('Could not revert status:', shortError(e));
    }

    await answer(callbackId, `Failed: ${shortError(error, 120)}`, true);
    return;
  }

  try {
    db.run(
      'UPDATE nsfw_requests SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?',
      action.to,
      Math.floor(Date.now() / 1000),
      fromId,
      requestId
    );
  } catch (e) {
    console.error('Final status update failed:', shortError(e));
  }

  await editQuote(msg, `${esc(msg.text || '')}\n\n<b>${esc(action.result)}</b>`, []);
  await answer(callbackId, 'Done.');
}
