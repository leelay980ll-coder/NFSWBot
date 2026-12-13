import { config } from './config.js';
import { chatSettings, setChatSetting } from './db.js';
import {
  esc,
  mention,
  sendQuote,
  reportError,
  deleteMessageSafe,
  isAdminMessage,
  ANONYMOUS_ADMIN_ID
} from './util.js';

export function hasLocation(message) {
  return Boolean(message?.location || message?.venue?.location);
}

export function isLiveLocation(message) {
  const loc = message?.location;
  return Boolean(loc && (loc.live_period || loc.heading !== undefined));
}

/**
 * Deletes Telegram locations / live locations (original and edited messages).
 * Returns true when the message was a location that was handled here (deleted or delete failed).
 */
export async function moderateLocation(message, { edited = false, settings } = {}) {
  if (!hasLocation(message)) return false;

  const chat = message.chat;
  const user = message.from;
  const s = settings || chatSettings(chat.id);

  if (!s.location_enabled) return false;
  if (user && config.locationWhitelist.includes(user.id)) return false;

  const live = isLiveLocation(message);
  const del = await deleteMessageSafe(chat.id, message.message_id);

  // Already deleted (duplicate / live-location update): nothing more to do
  if (del.gone) return true;

  if (!del.deleted) {
    await reportError(
      chat.id,
      'Location could not be deleted',
      `Give the bot the Delete messages admin permission. Reason: ${del.error}`
    );
    return true;
  }

  const sender =
    user && user.id !== ANONYMOUS_ADMIN_ID
      ? mention(user)
      : esc(message.sender_chat?.title || 'Anonymous admin');

  await sendQuote(
    chat.id,
    '📍 <b>Location removed</b>\n' +
      `User: ${sender}\n` +
      `Type: ${live ? 'live location' : 'location'}${edited ? ' (edited)' : ''}\n` +
      'Sharing locations is not allowed in this group.'
  );

  return true;
}

// /location on | off  (group admins only)
export async function handleLocationCommand(message, args) {
  const chat = message.chat;

  if (!(await isAdminMessage(message))) {
    await sendQuote(chat.id, 'Only group admins can use this command.');
    return;
  }

  const arg = String(args || '').trim().toLowerCase();

  if (arg !== 'on' && arg !== 'off') {
    const state = chatSettings(chat.id).location_enabled ? 'ON' : 'OFF';
    await sendQuote(
      chat.id,
      `📍 <b>Location moderation:</b> ${state}\n` +
        'Use <code>/location on</code> or <code>/location off</code>.'
    );
    return;
  }

  setChatSetting(chat.id, 'location_enabled', arg === 'on' ? 1 : 0);
  await sendQuote(
    chat.id,
    `📍 <b>Location moderation ${arg === 'on' ? 'enabled' : 'disabled'}</b>.`
  );
}
