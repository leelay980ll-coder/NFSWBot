import { api, BotApiError } from './telegram.js';
import { db, ensureChat, ensureUser, chatSettings, setChatSetting } from './db.js';
import { state } from './state.js';
import { handleLocationCommand } from './location.js';
import { handleLinkCommand, handleBlacklistCommand, handleMentionCommand } from './rules.js';
import { shortError, sendQuote, isGroupOwner, isBotOwner, sleep } from './util.js';

const HELP =
  '👋 <b>NSFW Moderation Bot</b>\n' +
  'I scan text, captions, photos, stickers, animated stickers, GIFs, videos, video notes and ' +
  'custom emoji in groups (several frames per video), and the profile photos of new members. ' +
  'Edited messages are checked again.\n\n' +
  'Add me to a supergroup as an admin with the <b>Delete messages</b> and <b>Ban users</b> permissions.\n\n' +
  '<b>Group commands</b>\n' +
  '/location on|off – delete locations (admins)\n' +
  '/link on|off – block adult / blacklisted links (admins)\n' +
  '/blacklist add|del|list – manage blocked domains (admins)\n' +
  '/mention on|off|limit N|block|unblock – mention rules (admins)\n' +
  '/stop · /start – pause / resume moderation (group owner)';

export function helpText() {
  return HELP;
}

async function stats(chatId) {
  const chats = db.all('SELECT alive FROM bot_chats');
  const users = db.all('SELECT alive FROM bot_users');

  const liveChats = chats.filter((c) => c.alive === 1).length;
  const liveUsers = users.filter((u) => u.alive === 1).length;

  await sendQuote(
    chatId,
    '📊 <b>Bot Stats</b>\n' +
      `Chats: <code>${chats.length}</code>\n` +
      `Users: <code>${users.length}</code>\n` +
      `Live: <code>${liveChats + liveUsers}</code> ` +
      `(chats ${liveChats} / users ${liveUsers})`
  );
}

async function sendOne(target, source, copy, text) {
  const run = () => {
    if (source) {
      const p = {
        chat_id: target,
        from_chat_id: source.chat.id,
        message_id: source.message_id
      };
      return copy ? api.copyMessage(p) : api.forwardMessage(p);
    }
    return api.sendMessage({ chat_id: target, text });
  };

  try {
    await run();
  } catch (e) {
    if (e instanceof BotApiError && e.code === 429) {
      await sleep(3000);
      await run();
      return;
    }
    throw e;
  }
}

async function broadcast(message, args) {
  let rest = args || '';
  const flags = new Set();
  let m;

  while ((m = rest.match(/^\s*-(\w+)/))) {
    flags.add(m[1].toLowerCase());
    rest = rest.slice(m[0].length);
  }

  rest = rest.trim();

  const source = message.reply_to_message || null;

  if (!source && !rest) {
    await sendQuote(
      message.chat.id,
      '📢 <b>Broadcast</b>\n' +
        'Reply to a message, or write text after the flags.\n\n' +
        '<code>/broadcast</code> – users + chats (forward)\n' +
        '<code>/broadcast -user</code> – users only\n' +
        '<code>/broadcast -chat</code> – chats only\n' +
        '<code>/broadcast -copy</code> – copy (no forward header)\n' +
        '<code>/broadcast -user -copy</code> – users only, copy'
    );
    return;
  }

  const copy = flags.has('copy');
  const wantUsers = flags.has('user') || !flags.has('chat');
  const wantChats = flags.has('chat') || !flags.has('user');

  const targets = [];

  if (wantUsers) {
    for (const u of db.all('SELECT id, alive FROM bot_users')) {
      if (u.alive === 1) targets.push({ id: u.id, table: 'bot_users' });
    }
  }

  if (wantChats) {
    for (const c of db.all('SELECT id, alive FROM bot_chats')) {
      if (c.alive === 1) targets.push({ id: c.id, table: 'bot_chats' });
    }
  }

  await sendQuote(message.chat.id, `📢 Broadcasting to <code>${targets.length}</code> targets...`);

  let ok = 0;
  let failed = 0;

  for (const t of targets) {
    try {
      await sendOne(t.id, source, copy, rest);
      ok++;
    } catch (e) {
      failed++;

      const desc = String(e?.description || e?.message || '');

      if (e instanceof BotApiError && (e.code === 403 || /chat not found|deactivated|kicked/i.test(desc))) {
        try {
          db.run(`UPDATE ${t.table} SET alive = 0 WHERE id = ?`, t.id);
        } catch (err) {
          console.error('markDead failed:', shortError(err));
        }
      }
    }

    await sleep(60);
  }

  await sendQuote(
    message.chat.id,
    '✅ <b>Broadcast finished</b>\n' +
      `Sent: <code>${ok}</code>\n` +
      `Failed: <code>${failed}</code>`
  );
}

/** Returns true when the message was a command handled here. */
export async function handleCommands(message) {
  const chat = message.chat;
  const user = message.from;

  if (!chat?.id || !user) return false;

  const inGroup = chat.type === 'group' || chat.type === 'supergroup';

  try {
    if (chat.type === 'private') ensureUser(user.id);
    else if (inGroup) ensureChat(chat);
  } catch (e) {
    console.error('track failed:', shortError(e));
  }

  const m = String(message.text || '')
    .trim()
    .match(/^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/);

  if (!m) return false;

  const cmd = m[1].toLowerCase();
  const target = (m[2] || '').toLowerCase();
  const args = m[3] || '';

  if (target && target !== state.username) return false;

  const owner = isBotOwner(user.id);

  if (cmd === 'stats') {
    if (!owner) return true;
    await stats(chat.id);
    return true;
  }

  if (cmd === 'broadcast') {
    if (!owner) return true;
    await broadcast(message, args);
    return true;
  }

  if (inGroup) {
    switch (cmd) {
      case 'location':
        await handleLocationCommand(message, args);
        return true;
      case 'link':
        await handleLinkCommand(message, args);
        return true;
      case 'blacklist':
        await handleBlacklistCommand(message, args);
        return true;
      case 'mention':
        await handleMentionCommand(message, args);
        return true;
      case 'help':
        await sendQuote(chat.id, HELP);
        return true;
      case 'stop':
      case 'start': {
        if (!owner && !(await isGroupOwner(chat.id, user.id))) {
          await sendQuote(chat.id, 'Only the group owner can use this command.');
          return true;
        }

        const enable = cmd === 'start';
        setChatSetting(chat.id, 'enabled', enable ? 1 : 0);

        await sendQuote(
          chat.id,
          enable
            ? '✅ <b>Moderation enabled</b> in this group.'
            : '⏸ <b>Moderation stopped</b> in this group. Use /start to enable it again.'
        );
        return true;
      }
      default:
        break;
    }
  }

  // private /start, /help etc. continue in the message handler
  return false;
}

export { chatSettings };
