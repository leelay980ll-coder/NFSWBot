import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });

const raw = new DatabaseSync(path.join(config.dataDir, 'bot.sqlite'));

raw.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS bot_chats (
  id               INTEGER PRIMARY KEY,
  title            TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  alive            INTEGER NOT NULL DEFAULT 1,
  location_enabled INTEGER NOT NULL DEFAULT 1,
  link_enabled     INTEGER NOT NULL DEFAULT 1,
  mention_enabled  INTEGER NOT NULL DEFAULT 0,
  mention_limit    INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS bot_users (
  id    INTEGER PRIMARY KEY,
  alive INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS nsfw_requests (
  id               TEXT PRIMARY KEY,
  chat_id          INTEGER NOT NULL,
  user_id          INTEGER NOT NULL,
  owner_message_id INTEGER,
  category         TEXT,
  status           TEXT NOT NULL DEFAULT 'pending',
  created_at       INTEGER NOT NULL DEFAULT (unixepoch()),
  decided_at       INTEGER,
  decided_by       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nsfw_requests_chat_user ON nsfw_requests (chat_id, user_id);

CREATE TABLE IF NOT EXISTS link_blacklist (
  chat_id INTEGER NOT NULL,
  domain  TEXT NOT NULL,
  PRIMARY KEY (chat_id, domain)
);

CREATE TABLE IF NOT EXISTS mention_blacklist (
  chat_id  INTEGER NOT NULL,
  username TEXT NOT NULL,
  PRIMARY KEY (chat_id, username)
);

CREATE TABLE IF NOT EXISTS media_cache (
  unique_id  TEXT PRIMARY KEY,
  flagged    INTEGER NOT NULL,
  category   TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS processed (
  key TEXT PRIMARY KEY,
  ts  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS error_notice (
  chat_id INTEGER PRIMARY KEY,
  last    INTEGER NOT NULL
);
`);

const statements = new Map();

function prepare(sql) {
  let st = statements.get(sql);
  if (!st) {
    st = raw.prepare(sql);
    statements.set(sql, st);
  }
  return st;
}

// node:sqlite only accepts number | string | bigint | Buffer | null
function norm(params) {
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

export const db = {
  run: (sql, ...p) => prepare(sql).run(...norm(p)),
  get: (sql, ...p) => prepare(sql).get(...norm(p)) ?? null,
  all: (sql, ...p) => prepare(sql).all(...norm(p)),
  close: () => raw.close()
};

const now = () => Math.floor(Date.now() / 1000);

// ---------- duplicate-processing guard ----------

/** true = this caller owns the key (first time, or older than ttlSec). */
export function claim(key, ttlSec = 600) {
  const t = now();
  const ins = db.run('INSERT OR IGNORE INTO processed (key, ts) VALUES (?, ?)', key, t);
  if (ins.changes === 1) return true;

  const upd = db.run('UPDATE processed SET ts = ? WHERE key = ? AND ts <= ?', t, key, t - ttlSec);
  return upd.changes === 1;
}

export function pruneOld() {
  const t = now();
  db.run('DELETE FROM processed WHERE ts < ?', t - 86400);
  db.run('DELETE FROM media_cache WHERE created_at < ?', t - 30 * 86400);
}

// ---------- media verdict cache ----------

export function getCache(uniqueId) {
  if (!uniqueId) return null;
  return db.get('SELECT flagged, category FROM media_cache WHERE unique_id = ?', uniqueId);
}

export function setCache(uniqueId, flagged, category) {
  if (!uniqueId) return;
  db.run(
    `INSERT INTO media_cache (unique_id, flagged, category, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(unique_id) DO UPDATE SET flagged = excluded.flagged,
       category = excluded.category, created_at = excluded.created_at`,
    uniqueId,
    flagged ? 1 : 0,
    category || null,
    now()
  );
}

// ---------- chats / users ----------

const knownChats = new Set();

export function ensureChat(chat) {
  if (!chat?.id) return;
  if (knownChats.has(chat.id)) return;

  db.run(
    `INSERT INTO bot_chats (id, title) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, alive = 1`,
    chat.id,
    chat.title || ''
  );
  knownChats.add(chat.id);
}

export function markChatDead(chatId) {
  db.run('UPDATE bot_chats SET alive = 0 WHERE id = ?', chatId);
  knownChats.delete(chatId);
}

export function ensureUser(userId) {
  db.run(
    `INSERT INTO bot_users (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET alive = 1`,
    userId
  );
}

const DEFAULT_SETTINGS = {
  enabled: true,
  location_enabled: true,
  link_enabled: true,
  mention_enabled: false,
  mention_limit: 5
};

export function chatSettings(chatId) {
  const row = db.get('SELECT * FROM bot_chats WHERE id = ?', chatId);
  if (!row) return { ...DEFAULT_SETTINGS };

  return {
    enabled: row.enabled !== 0,
    location_enabled: row.location_enabled !== 0,
    link_enabled: row.link_enabled !== 0,
    mention_enabled: row.mention_enabled !== 0,
    mention_limit: Number(row.mention_limit) || 5
  };
}

const SETTING_COLUMNS = new Set([
  'enabled',
  'location_enabled',
  'link_enabled',
  'mention_enabled',
  'mention_limit'
]);

export function setChatSetting(chatId, column, value) {
  if (!SETTING_COLUMNS.has(column)) throw new Error(`Unknown setting: ${column}`);

  db.run(
    `INSERT INTO bot_chats (id) VALUES (?) ON CONFLICT(id) DO NOTHING`,
    chatId
  );
  db.run(`UPDATE bot_chats SET ${column} = ? WHERE id = ?`, value, chatId);
}
