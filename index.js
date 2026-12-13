import { pathToFileURL } from 'node:url';
import { config, validateConfig } from './config.js';
import { api, BotApiError } from './telegram.js';
import { state } from './state.js';
import { db, markChatDead, ensureChat, pruneOld } from './db.js';
import { handleCommands, helpText } from './admin.js';
import { moderateMessage } from './moderate.js';
import { handleCallback } from './callbacks.js';
import { handleChatMember, handleNewChatMembers } from './members.js';
import { shortError, sendQuote, reportError, sleep } from './util.js';

const ALLOWED_UPDATES = [
  'message',
  'edited_message',
  'callback_query',
  'chat_member',
  'my_chat_member'
];

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.waiting = [];
  }

  async run(fn) {
    if (this.active >= this.max) {
      await new Promise((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
}

async function handlePrivate(message) {
  const t = String(message.text || '').trim();
  if (!/^\/(start|help)(@\w+)?(\s|$)/i.test(t)) return;
  await sendQuote(message.chat.id, helpText());
}

async function onMessage(message) {
  if (!message?.chat?.id || !message?.message_id) return;

  try {
    // /stats, /broadcast, /stop, /start, /location, /link, ... + chat/user tracking
    if (await handleCommands(message)) return;

    if (message.chat.type === 'private') {
      await handlePrivate(message);
      return;
    }

    if (Array.isArray(message.new_chat_members)) await handleNewChatMembers(message);

    await moderateMessage(message, { edited: false });
  } catch (error) {
    console.error('message handler error:', shortError(error));
    if (message.chat.type !== 'private') {
      await reportError(message.chat.id, 'Unexpected error', shortError(error));
    }
  }
}

async function onEditedMessage(message) {
  if (!message?.chat?.id || !message?.message_id) return;

  try {
    await moderateMessage(message, { edited: true });
  } catch (error) {
    console.error('edited_message handler error:', shortError(error));
  }
}

async function onMyChatMember(update) {
  const chat = update?.chat;
  const status = update?.new_chat_member?.status;
  if (!chat?.id) return;

  if (chat.type === 'private') {
    if (status === 'kicked') db.run('UPDATE bot_users SET alive = 0 WHERE id = ?', chat.id);
    return;
  }

  if (chat.type !== 'group' && chat.type !== 'supergroup') return;

  if (status === 'kicked' || status === 'left') markChatDead(chat.id);
  else ensureChat(chat);
}

async function handleUpdate(update) {
  if (update.message) return onMessage(update.message);
  if (update.edited_message) return onEditedMessage(update.edited_message);
  if (update.callback_query) return handleCallback(update.callback_query);
  if (update.chat_member) return handleChatMember(update.chat_member);
  if (update.my_chat_member) return onMyChatMember(update.my_chat_member);
}

export async function start({ handleSignals = true } = {}) {
  const errors = validateConfig();
  if (errors.length > 0) throw new Error(`Configuration problem:\n - ${errors.join('\n - ')}`);

  const me = await api.getMe();
  state.botId = me.id;
  state.username = String(me.username || '').toLowerCase();

  // getUpdates cannot be used while a webhook (for example TGCloud's) is set
  try {
    await api.deleteWebhook({ drop_pending_updates: false });
  } catch (e) {
    console.error('deleteWebhook failed:', shortError(e));
  }

  console.log(`Bot @${state.username} started (long polling).`);

  const controller = new AbortController();
  const semaphore = new Semaphore(config.concurrency);
  const inflight = new Set();
  let stopped = false;
  let offset = 0;

  const dispatch = (update) => {
    const p = semaphore
      .run(() => handleUpdate(update))
      .catch((e) => console.error('update failed:', shortError(e)))
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  const loop = (async () => {
    while (!stopped) {
      let updates;

      try {
        updates = await api.getUpdates(
          { offset, timeout: 30, allowed_updates: ALLOWED_UPDATES },
          { timeoutMs: 45000, signal: controller.signal }
        );
      } catch (e) {
        if (stopped) break;

        if (e instanceof BotApiError && e.code === 409) {
          console.error('getUpdates conflict: another instance (or a webhook) is using this bot token.');
        } else {
          console.error('getUpdates failed:', shortError(e));
        }

        await sleep(3000);
        continue;
      }

      for (const update of updates || []) {
        offset = update.update_id + 1;
        dispatch(update);
      }
    }
  })();

  const pruneTimer = setInterval(() => {
    try {
      pruneOld();
    } catch (e) {
      console.error('prune failed:', shortError(e));
    }
  }, 60 * 60 * 1000);
  pruneTimer.unref();

  async function stop() {
    if (stopped) return;
    stopped = true;
    controller.abort();
    clearInterval(pruneTimer);

    await loop.catch(() => {});
    await Promise.race([Promise.allSettled([...inflight]), sleep(20000)]);
  }

  if (handleSignals) {
    const onSignal = (sig) => {
      console.log(`${sig} received, shutting down...`);
      stop().finally(() => process.exit(0));
    };
    process.once('SIGINT', () => onSignal('SIGINT'));
    process.once('SIGTERM', () => onSignal('SIGTERM'));
  }

  return { stop };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  if (process.argv.includes('--check')) {
    const { selfCheck } = await import('./check.js');
    const ok = await selfCheck();
    process.exit(ok ? 0 : 1);
  }

  start().catch((e) => {
    console.error(shortError(e, 1000));
    process.exit(1);
  });
}
