import { config } from './config.js';

export class ModerationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ModerationError';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function clean(message) {
  return String(message || '')
    .replace(/sk-[A-Za-z0-9_\-*.]+/g, '[redacted]')
    .slice(0, 300);
}

export function getFlaggedCategories(result) {
  const categories = (result && result.categories) || {};
  return Object.keys(categories).filter((name) => categories[name] === true);
}

export function isSexualContent(result) {
  const categories = (result && result.categories) || {};
  return categories['sexual'] === true || categories['sexual/minors'] === true;
}

/**
 * Checks ONE text and/or ONE image with OpenAI's (free) moderation endpoint.
 * image = { buf: Buffer, mime: 'image/jpeg' | 'image/png' | 'image/webp' }
 */
export async function moderate({ text = '', image = null } = {}) {
  if (!config.openaiKey) throw new ModerationError('OpenAI API key is not configured.');

  const input = [];

  const t = String(text || '').trim();
  if (t) input.push({ type: 'text', text: t.slice(0, 20000) });

  if (image?.buf?.length) {
    input.push({
      type: 'image_url',
      image_url: { url: `data:${image.mime};base64,${image.buf.toString('base64')}` }
    });
  }

  if (!input.length) {
    return { flagged: false, categories: {}, category_scores: {} };
  }

  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1000 * attempt);

    let res;
    try {
      res = await fetch(config.openaiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiKey}`
        },
        body: JSON.stringify({ model: config.openaiModel, input }),
        signal: AbortSignal.timeout(30000)
      });
    } catch (e) {
      lastError = new ModerationError(`OpenAI request failed: ${e?.cause?.code || e?.name || 'network error'}`);
      continue;
    }

    const rawBody = await res.text();
    let data = null;
    try {
      data = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      data = null;
    }

    if (res.status === 429 || res.status >= 500) {
      lastError = new ModerationError(
        clean(data?.error?.message) || `OpenAI API error ${res.status}`
      );
      continue;
    }

    if (!res.ok) {
      throw new ModerationError(clean(data?.error?.message) || `OpenAI API error ${res.status}`);
    }

    const result = data?.results?.[0];
    if (!result) throw new ModerationError('OpenAI returned an empty moderation result.');

    return {
      flagged: Boolean(result.flagged),
      categories: result.categories || {},
      category_scores: result.category_scores || {}
    };
  }

  throw lastError || new ModerationError('OpenAI request failed.');
}
