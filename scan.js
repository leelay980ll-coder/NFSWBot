import { config } from './config.js';
import { getFileBytes } from './telegram.js';
import { extractFrames } from './media.js';
import { moderate, isSexualContent, getFlaggedCategories, ModerationError } from './openai.js';
import { getCache, setCache } from './db.js';
import { shortError } from './util.js';

const FRAME_WORKERS = 3;

export { ModerationError };

/** Checks every frame (a few in parallel) and stops at the first sexual one. */
export async function checkFrames(frames) {
  let flagged = null;
  let failure = null;
  let next = 0;

  async function worker() {
    while (!flagged && !failure) {
      const i = next++;
      if (i >= frames.length) return;

      try {
        const result = await moderate({ image: frames[i] });
        if (isSexualContent(result)) {
          flagged = getFlaggedCategories(result).join(', ') || 'sexual';
        }
      } catch (e) {
        failure = e;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(FRAME_WORKERS, frames.length) }, worker)
  );

  if (flagged) return { flagged: true, category: flagged };
  if (failure) throw failure;
  return { flagged: false, category: null };
}

/**
 * Scans one media source.
 *
 * src = { label, uniqueId, fileId, thumbId, maxFrames }
 *
 * Returns one of
 *   { status: 'flagged', category }
 *   { status: 'clean', partial: false }                full file / all frames checked
 *   { status: 'clean', partial: true, reason }         only the preview frame was checked
 *   { status: 'unchecked', reason }                    nothing could be checked
 *
 * Throws ModerationError when the moderation API itself fails (caller must NOT delete then).
 */
export async function scanSource(src) {
  const cached = getCache(src.uniqueId);
  if (cached) {
    return cached.flagged
      ? { status: 'flagged', category: cached.category || 'sexual' }
      : { status: 'clean', partial: false };
  }

  let fullError = src.fileId ? null : 'no file';

  // 1) the real file -> several frames
  if (src.fileId) {
    try {
      const bytes = await getFileBytes(src.fileId);
      const frames = await extractFrames(bytes, { maxFrames: src.maxFrames || config.maxFrames });
      const verdict = await checkFrames(frames);

      if (verdict.flagged) {
        setCache(src.uniqueId, true, verdict.category);
        return { status: 'flagged', category: verdict.category };
      }

      setCache(src.uniqueId, false, null);
      return { status: 'clean', partial: false };
    } catch (e) {
      if (e instanceof ModerationError) throw e;
      fullError = shortError(e, 120);
    }
  }

  // 2) fallback: Telegram's own preview frame (one image)
  if (src.thumbId) {
    try {
      const bytes = await getFileBytes(src.thumbId);
      const frames = await extractFrames(bytes, { maxFrames: 1 });
      const verdict = await checkFrames(frames);

      if (verdict.flagged) {
        setCache(src.uniqueId, true, verdict.category);
        return { status: 'flagged', category: verdict.category };
      }

      return { status: 'clean', partial: true, reason: fullError };
    } catch (e) {
      if (e instanceof ModerationError) throw e;
      return { status: 'unchecked', reason: `${fullError}; preview: ${shortError(e, 80)}` };
    }
  }

  return { status: 'unchecked', reason: fullError || 'no preview available' };
}
