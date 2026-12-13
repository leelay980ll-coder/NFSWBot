import { db, chatSettings, setChatSetting } from './db.js';
import {
  esc,
  mention,
  sendQuote,
  deleteMessageSafe,
  isAdminMessage,
  ANONYMOUS_ADMIN_ID
} from './util.js';

// Well-known adult sites (matched on the domain and all of its sub-domains).
const ADULT_DOMAINS = [
  'pornhub.com', 'xvideos.com', 'xnxx.com', 'xhamster.com', 'redtube.com',
  'youporn.com', 'tube8.com', 'spankbang.com', 'eporner.com', 'beeg.com',
  'porn.com', 'brazzers.com', 'onlyfans.com', 'fansly.com', 'chaturbate.com',
  'stripchat.com', 'bongacams.com', 'livejasmin.com', 'cam4.com', 'camsoda.com',
  'rule34.xxx', 'e-hentai.org', 'exhentai.org', 'nhentai.net', 'hentaihaven.xxx',
  'motherless.com', 'thothub.to', 'erome.com', 'fapello.com', 'xhamsterlive.com'
];

const ADULT_TLDS = new Set(['xxx', 'porn', 'sex', 'sexy', 'adult']);

export function normalizeDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.replace(/^www\./, '');
  s = s.split(/[/?#:]/)[0].replace(/\.$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(s) ? s : null;
}

function hostOf(raw) {
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** Every link host in a message (text/caption entities, text links, plain URLs). */
export function extractHosts(message) {
  const text = String(message.text || message.caption || '');
  const entities = message.entities || message.caption_entities || [];
  const hosts = new Set();

  for (const e of entities) {
    let raw = null;

    if (e.type === 'url') raw = text.substring(e.offset, e.offset + e.length);
    else if (e.type === 'text_link') raw = e.url;

    const host = raw ? hostOf(raw) : null;
    if (host) hosts.add(host);
  }

  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const host = hostOf(m[0]);
    if (host) hosts.add(host);
  }

  return hosts;
}

function matchesDomain(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Returns the rule that blocked this host, or null. */
export function blockedReason(host, chatId) {
  for (const d of ADULT_DOMAINS) {
    if (matchesDomain(host, d)) return 'adult site';
  }

  const tld = host.split('.').pop();
  if (ADULT_TLDS.has(tld)) return 'adult domain';

  const rows = db.all('SELECT domain FROM link_blacklist WHERE chat_id = ?', chatId);
  for (const r of rows) {
    if (matchesDomain(host, r.domain)) return 'blacklisted link';
  }

  return null;
}

function mentionsIn(message) {
  const text = String(message.text || message.caption || '');
  const entities = message.entities || message.caption_entities || [];

  const names = [];
  let count = 0;

  for (const e of entities) {
    if (e.type === 'mention') {
      count++;
      names.push(text.substring(e.offset + 1, e.offset + e.length).toLowerCase());
    } else if (e.type === 'text_mention') {
      count++;
    }
  }

  return { count, names };
}

/**
 * Link + mention rules. Group admins and the bot owner are exempt.
 * Returns true when the message was deleted here.
 */
export async function moderateRules(message, { edited = false, settings } = {}) {
  const chat = message.chat;
  const s = settings || chatSettings(chat.id);

  let violation = null;

  if (s.link_enabled) {
    for (const host of extractHosts(message)) {
      const why = blockedReason(host, chat.id);
      if (why) {
        violation = { icon: '🔗', title: 'Link removed', detail: `${why}: ${host}` };
        break;
      }
    }
  }

  if (!violation && s.mention_enabled) {
    const { count, names } = mentionsIn(message);
    const blocked = db.all('SELECT username FROM mention_blacklist WHERE chat_id = ?', chat.id)
      .map((r) => r.username);

    const hit = names.find((n) => blocked.includes(n));

    if (hit) {
      violation = { icon: '📣', title: 'Mention removed', detail: `blocked mention: @${hit}` };
    } else if (count > s.mention_limit) {
      violation = {
        icon: '📣',
        title: 'Mention spam removed',
        detail: `${count} mentions (limit ${s.mention_limit})`
      };
    }
  }

  if (!violation) return false;
  if (await isAdminMessage(message)) return false;

  const del = await deleteMessageSafe(chat.id, message.message_id);
  if (del.gone) return true;

  const user = message.from;
  const sender =
    user && user.id !== ANONYMOUS_ADMIN_ID
      ? mention(user)
      : esc(message.sender_chat?.title || 'Anonymous admin');

  await sendQuote(
    chat.id,
    `${violation.icon} <b>${violation.title}</b>${edited ? ' (edited)' : ''}\n` +
      `User: ${sender}\n` +
      `Reason: ${esc(violation.detail)}` +
      (del.deleted ? '' : `\n\nDelete error: ${esc(del.error)}`)
  );

  return true;
}

// ---------- admin commands ----------

export async function handleLinkCommand(message, args) {
  const chat = message.chat;

  if (!(await isAdminMessage(message))) {
    await sendQuote(chat.id, 'Only group admins can use this command.');
    return;
  }

  const arg = String(args || '').trim().toLowerCase();

  if (arg === 'on' || arg === 'off') {
    setChatSetting(chat.id, 'link_enabled', arg === 'on' ? 1 : 0);
    await sendQuote(chat.id, `🔗 <b>Link moderation ${arg === 'on' ? 'enabled' : 'disabled'}</b>.`);
    return;
  }

  const state = chatSettings(chat.id).link_enabled ? 'ON' : 'OFF';
  await sendQuote(
    chat.id,
    `🔗 <b>Link moderation:</b> ${state}\n` +
      'Blocks adult sites and your blacklist. Admins are exempt.\n' +
      '<code>/link on</code> · <code>/link off</code>\n' +
      '<code>/blacklist add example.com</code>\n' +
      '<code>/blacklist del example.com</code>\n' +
      '<code>/blacklist list</code>'
  );
}

export async function handleBlacklistCommand(message, args) {
  const chat = message.chat;

  if (!(await isAdminMessage(message))) {
    await sendQuote(chat.id, 'Only group admins can use this command.');
    return;
  }

  const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || '').toLowerCase();

  if (sub === 'list' || !sub) {
    const rows = db.all('SELECT domain FROM link_blacklist WHERE chat_id = ? ORDER BY domain', chat.id);
    await sendQuote(
      chat.id,
      '🔗 <b>Blacklisted domains</b>\n' +
        (rows.length ? rows.map((r) => `• <code>${esc(r.domain)}</code>`).join('\n') : 'None yet.') +
        '\n\n<code>/blacklist add example.com</code>'
    );
    return;
  }

  if (sub !== 'add' && sub !== 'del') {
    await sendQuote(chat.id, 'Use <code>/blacklist add|del|list</code>.');
    return;
  }

  const domain = normalizeDomain(parts[1]);
  if (!domain) {
    await sendQuote(chat.id, 'Please give a valid domain, for example <code>example.com</code>.');
    return;
  }

  if (sub === 'add') {
    db.run('INSERT OR IGNORE INTO link_blacklist (chat_id, domain) VALUES (?, ?)', chat.id, domain);
    await sendQuote(chat.id, `✅ Added <code>${esc(domain)}</code> to the blacklist.`);
  } else {
    db.run('DELETE FROM link_blacklist WHERE chat_id = ? AND domain = ?', chat.id, domain);
    await sendQuote(chat.id, `✅ Removed <code>${esc(domain)}</code> from the blacklist.`);
  }
}

export async function handleMentionCommand(message, args) {
  const chat = message.chat;

  if (!(await isAdminMessage(message))) {
    await sendQuote(chat.id, 'Only group admins can use this command.');
    return;
  }

  const parts = String(args || '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || '').toLowerCase();

  if (sub === 'on' || sub === 'off') {
    setChatSetting(chat.id, 'mention_enabled', sub === 'on' ? 1 : 0);
    await sendQuote(chat.id, `📣 <b>Mention moderation ${sub === 'on' ? 'enabled' : 'disabled'}</b>.`);
    return;
  }

  if (sub === 'limit') {
    const n = Math.floor(Number(parts[1]));
    if (!Number.isFinite(n) || n < 1 || n > 50) {
      await sendQuote(chat.id, 'Use <code>/mention limit 5</code> (1 to 50).');
      return;
    }
    setChatSetting(chat.id, 'mention_limit', n);
    await sendQuote(chat.id, `📣 Mention limit set to <code>${n}</code> per message.`);
    return;
  }

  if (sub === 'block' || sub === 'unblock') {
    const name = String(parts[1] || '').replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(name)) {
      await sendQuote(chat.id, 'Please give a username, for example <code>/mention block @spambot</code>.');
      return;
    }

    if (sub === 'block') {
      db.run('INSERT OR IGNORE INTO mention_blacklist (chat_id, username) VALUES (?, ?)', chat.id, name);
      await sendQuote(chat.id, `✅ Mentions of <code>@${esc(name)}</code> are now blocked.`);
    } else {
      db.run('DELETE FROM mention_blacklist WHERE chat_id = ? AND username = ?', chat.id, name);
      await sendQuote(chat.id, `✅ <code>@${esc(name)}</code> is no longer blocked.`);
    }
    return;
  }

  const s = chatSettings(chat.id);
  await sendQuote(
    chat.id,
    `📣 <b>Mention moderation:</b> ${s.mention_enabled ? 'ON' : 'OFF'} (limit ${s.mention_limit})\n` +
      'Admins are exempt.\n' +
      '<code>/mention on</code> · <code>/mention off</code>\n' +
      '<code>/mention limit 5</code>\n' +
      '<code>/mention block @name</code> · <code>/mention unblock @name</code>'
  );
}
