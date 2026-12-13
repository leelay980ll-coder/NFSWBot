import { config } from './config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class BotApiError extends Error {
  constructor(method, code, description, parameters) {
    super(description || `Bot API error ${code}`);
    this.name = 'BotApiError';
    this.method = method;
    this.code = code;
    this.description = description || '';
    this.parameters = parameters || {};
  }
}

export class FileTooBigError extends Error {
  constructor(size) {
    super(`File is too big to download (${Math.round((size || 0) / 1024 / 1024)} MB).`);
    this.name = 'FileTooBigError';
  }
}

async function request(method, params = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const url = `${config.apiBase}/bot${config.botToken}/${method}`;
  let attempt = 0;

  for (;;) {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (opts.signal) signals.push(opts.signal);

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params ?? {}),
        signal: AbortSignal.any(signals)
      });
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      throw new Error(`Network error calling ${method}: ${e?.cause?.code || e?.name || 'fetch failed'}`);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (data?.ok) return data.result;

    const code = data?.error_code ?? res.status;
    const retryAfter = Number(data?.parameters?.retry_after || 0);

    if (code === 429 && retryAfter > 0 && retryAfter <= 30 && attempt < 2) {
      attempt++;
      await sleep((retryAfter + 1) * 1000);
      continue;
    }

    throw new BotApiError(method, code, data?.description, data?.parameters);
  }
}

// api.sendMessage({...}) -> result (envelope unwrapped, errors throw BotApiError)
export const api = new Proxy(
  {},
  {
    get(_target, method) {
      if (typeof method !== 'string' || method === 'then') return undefined;
      return (params, opts) => request(method, params, opts);
    }
  }
);

export async function getFileBytes(fileId, maxBytes = config.maxMediaBytes) {
  const file = await request('getFile', { file_id: fileId });

  if (!file?.file_path) throw new Error('Telegram returned no file_path.');
  if (typeof file.file_size === 'number' && file.file_size > maxBytes) {
    throw new FileTooBigError(file.file_size);
  }

  let res;
  try {
    res = await fetch(`${config.apiBase}/file/bot${config.botToken}/${file.file_path}`, {
      signal: AbortSignal.timeout(60000)
    });
  } catch (e) {
    throw new Error(`File download failed: ${e?.cause?.code || e?.name || 'fetch failed'}`);
  }

  if (!res.ok) throw new Error(`File download failed (HTTP ${res.status}).`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new FileTooBigError(buf.length);
  if (buf.length === 0) throw new Error('Downloaded file is empty.');

  return buf;
}
