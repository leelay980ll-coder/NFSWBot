import { config } from './config.js';
import { api } from './telegram.js';
import { db, claim, chatSettings } from './db.js';
import { scanSource } from './scan.js';
import { pickPhoto } from './moderate.js';
import {
  esc,
  mention,
  shortError,
  sendQuote,
  reportError,
  generateId,
  LOCKED_PERMISSIONS
} from './util.js';

function isInChat(m) {
  if (!m) return false;
  if (['member', 'administrator', 'creator'].includes(m.status)) return true;
  if (m.status === 'restricted') return m.is_member === true;
  return false;
}

/** Checks the profile photos of a member who just joined; flagged members wait for the owner's decision. */
export async function checkNewMember(chat, user) {
  if (!claim(`join:${chat.id}:${user.id}`, 120)) return;

  // Skip if a decision is already pending for this member
  const existing = db.get(
    `SELECT id FROM nsfw_requests WHERE chat_id = ? AND user_id = ? AND status = 'pending'`,
    chat.id,
    user.id
  );
  if (existing) return;

  // No profile photo (or hidden by privacy settings) => nothing to check
  const photos = await api.getUserProfilePhotos({ user_id: user.id, limit: config.profilePhotos });
  const sets = Array.isArray(photos?.photos) ? photos.photos : [];
  if (sets.length === 0) return;

  let flagged = null;
  const problems = [];

  try {
    for (const sizes of sets) {
      if (!Array.isArray(sizes) || sizes.length === 0) continue;

      const p = pickPhoto(sizes);
      if (!p?.file_id) continue;

      const verdict = await scanSource({
        label: 'profile photo',
        uniqueId: p.file_unique_id,
        fileId: p.file_id,
        thumbId: null,
        maxFrames: 1
      });

      if (verdict.status === 'flagged') {
        flagged = verdict;
        break;
      }
      if (verdict.status === 'unchecked') problems.push(verdict.reason);
    }
  } catch (e) {
    await reportError(
      chat.id,
      'Profile photo check failed',
      `Member ${user.id} was not restricted. Reason: ${shortError(e)}`
    );
    return;
  }

  if (!flagged) {
    if (problems.length > 0) {
      await reportError(
        chat.id,
        'Profile photo could not be checked',
        `Member ${user.id}. Reason: ${problems.join('; ')}`
      );
    }
    return;
  }

  const category = flagged.category || 'sexual';
  const requestId = generateId();

  db.run(
    `INSERT INTO nsfw_requests (id, chat_id, user_id, category, status) VALUES (?, ?, ?, ?, 'pending')`,
    requestId,
    chat.id,
    user.id,
    category
  );

  // Restrict until the group owner decides (no expiry)
  try {
    await api.restrictChatMember({
      chat_id: chat.id,
      user_id: user.id,
      permissions: LOCKED_PERMISSIONS
    });
  } catch (e) {
    try {
      db.run(`UPDATE nsfw_requests SET status = 'failed' WHERE id = ?`, requestId);
    } catch (dbError) {
      console.error('DB update failed:', shortError(dbError));
    }

    await sendQuote(
      chat.id,
      '⚠️ <b>Profile photo flagged, but the member could not be restricted</b>\n' +
        `User: ${mention(user)}\n` +
        `ID: <code>${user.id}</code>\n` +
        `Category: <code>${esc(category)}</code>\n\n` +
        `Reason: ${esc(shortError(e))}\n` +
        'The bot needs the <b>Ban users</b> admin permission in a supergroup.'
    );
    return;
  }

  const sent = await sendQuote(
    chat.id,
    '⚠️ <b>Profile photo flagged</b>\n' +
      `User: ${mention(user)}\n` +
      `ID: <code>${user.id}</code>\n` +
      `Category: <code>${esc(category)}</code>\n\n` +
      'The member is restricted until the group owner decides.',
    [[
      { text: '✅ Approve', callback_data: `nsfw:approve:${requestId}` },
      { text: '⛔ Reject', callback_data: `nsfw:reject:${requestId}` }
    ]],
    { noDelete: true }
  );

  if (!sent?.message_id) {
    await reportError(
      chat.id,
      'Approval message could not be sent',
      `Member ${user.id} stays restricted. Unrestrict them manually in the group settings.`
    );
    return;
  }

  try {
    db.run('UPDATE nsfw_requests SET owner_message_id = ? WHERE id = ?', sent.message_id, requestId);
  } catch (e) {
    console.error('Could not store warning message id:', shortError(e));
  }
}

async function safeCheck(chat, user) {
  try {
    await checkNewMember(chat, user);
  } catch (error) {
    console.error('Profile moderation error:', shortError(error));
    await reportError(
      chat.id,
      'Profile photo check failed',
      `Member ${user.id}. Reason: ${shortError(error)}`
    );
  }
}

/** `chat_member` update (the bot must be an admin to receive it). */
export async function handleChatMember(chat_member) {
  const chat = chat_member?.chat;
  const oldMember = chat_member?.old_chat_member;
  const newMember = chat_member?.new_chat_member;
  const user = newMember?.user;

  if (!chat?.id || !user?.id || user.is_bot) return;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;
  if (!chatSettings(chat.id).enabled) return;

  // Only newly joined regular members
  if (!['member', 'restricted'].includes(newMember.status)) return;
  if (isInChat(oldMember) || !isInChat(newMember)) return;

  await safeCheck(chat, user);
}

/** "X joined the group" service message (works even when chat_member updates are not delivered). */
export async function handleNewChatMembers(message) {
  const chat = message?.chat;
  if (!chat?.id) return;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;
  if (!Array.isArray(message.new_chat_members)) return;
  if (!chatSettings(chat.id).enabled) return;

  for (const user of message.new_chat_members) {
    if (!user?.id || user.is_bot) continue;
    await safeCheck(chat, user);
  }
}
