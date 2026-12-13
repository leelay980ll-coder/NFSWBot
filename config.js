import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

function loadEnvFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;

    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

loadEnvFile(path.join(ROOT, '.env'));

const env = (key) => {
  const v = process.env[key];
  return v === undefined || v === '' ? undefined : v;
};

const num = (key, fallback) => {
  const v = env(key);
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const bool = (key, fallback) => {
  const v = env(key);
  if (v === undefined) return fallback;
  return /^(1|true|yes|on)$/i.test(v);
};

const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function defaultPython() {
  const venv = path.join(ROOT, '.venv', 'bin', 'python3');
  return fs.existsSync(venv) ? venv : 'python3';
}

export const config = {
  root: ROOT,
  botToken: env('BOT_TOKEN') || '',
  openaiKey: env('OPENAI_API_KEY') || '',
  ownerId: num('BOT_OWNER_ID', 0),

  apiBase: (env('TELEGRAM_API_BASE') || 'https://api.telegram.org').replace(/\/+$/, ''),
  openaiUrl: env('OPENAI_MODERATION_URL') || 'https://api.openai.com/v1/moderations',
  openaiModel: 'omni-moderation-latest',

  dataDir: path.resolve(ROOT, env('DATA_DIR') || 'data'),

  maxFrames: clamp(Math.floor(num('MAX_FRAMES', 8)), 1, 30),
  emojiFrames: clamp(Math.floor(num('EMOJI_FRAMES', 3)), 1, 10),
  frameMaxSide: clamp(Math.floor(num('FRAME_MAX_SIDE', 640)), 128, 2048),
  maxMediaBytes: clamp(num('MAX_MEDIA_MB', 20), 1, 20) * 1024 * 1024,
  profilePhotos: clamp(Math.floor(num('PROFILE_PHOTOS', 3)), 1, 10),
  maxEmojiScan: 10,

  strictMode: bool('STRICT_MODE', false),
  notifyPartial: bool('NOTIFY_PARTIAL', true),

  muteSeconds: Math.max(60, Math.floor(num('MUTE_SECONDS', 86400))),
  locationWhitelist: (env('LOCATION_WHITELIST') || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isSafeInteger(n) && n !== 0),

  concurrency: clamp(Math.floor(num('CONCURRENCY', 6)), 1, 32),

  ffmpegBin: env('FFMPEG_BIN') || 'ffmpeg',
  ffprobeBin: env('FFPROBE_BIN') || 'ffprobe',
  pythonBin: env('PYTHON_BIN') || defaultPython(),
  toolTimeoutMs: clamp(num('TOOL_TIMEOUT_MS', 60000), 5000, 300000)
};

export function validateConfig() {
  const errors = [];

  if (!config.botToken || !/^\d+:[\w-]{20,}$/.test(config.botToken)) {
    errors.push('BOT_TOKEN is missing or looks invalid (get it from @BotFather).');
  }
  if (!config.openaiKey) {
    errors.push('OPENAI_API_KEY is missing.');
  }
  if (!config.ownerId) {
    errors.push('BOT_OWNER_ID is missing (your own Telegram user ID).');
  }

  return errors;
}
