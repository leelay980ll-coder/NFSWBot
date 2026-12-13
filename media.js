import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const TGS_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'tgs_frames.py'
);

// Still images above this size are re-encoded to a smaller JPEG first
const MAX_STILL_BYTES = 3 * 1024 * 1024;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: config.toolTimeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = String(stderr || '');
          reject(err);
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      }
    );
  });
}

function toolError(prefix, err) {
  const detail = String(err?.stderr || err?.message || err)
    .trim()
    .split('\n')
    .slice(-2)
    .join(' ')
    .slice(0, 200);

  return new Error(`${prefix}: ${detail}`);
}

/** Detects the real file type from its first bytes (never trusts file names). */
export function sniff(buf) {
  if (!buf || buf.length < 12) return null;

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (buf[0] === 0x1f && buf[1] === 0x8b) return 'tgs';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  if (buf.toString('latin1', 4, 8) === 'ftyp') return 'mp4';

  return null;
}

function isAnimatedWebp(buf) {
  return buf.toString('latin1', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0;
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nsfwguard-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function probeDuration(file) {
  try {
    const { stdout } = await run(config.ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1',
      file
    ]);
    const d = parseFloat(stdout.trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

async function readFrame(file) {
  try {
    const buf = await fs.readFile(file);
    return buf.length > 0 ? { buf, mime: 'image/jpeg' } : null;
  } catch {
    return null;
  }
}

/** GIF / MP4 / WEBM / animated WEBP / big stills -> up to maxFrames JPEG frames spread over the clip. */
async function ffmpegFrames(buf, maxFrames) {
  const side = config.frameMaxSide;
  const scale = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;

  return withTempDir(async (dir) => {
    const input = path.join(dir, 'input.bin');
    await fs.writeFile(input, buf);

    const frames = [];
    const duration = await probeDuration(input);

    if (duration) {
      for (let i = 0; i < maxFrames; i++) {
        const t = Math.min((duration * (i + 0.5)) / maxFrames, Math.max(duration - 0.05, 0));
        const out = path.join(dir, `f${i}.jpg`);

        try {
          await run(config.ffmpegBin, [
            '-v', 'error', '-nostdin',
            '-ss', t.toFixed(3),
            '-i', input,
            '-frames:v', '1',
            '-vf', scale,
            '-q:v', '4',
            '-y', out
          ]);
        } catch {
          continue;
        }

        const f = await readFrame(out);
        if (f) frames.push(f);
      }
    }

    // Unknown duration (or seeking produced nothing): read the first frames sequentially
    if (frames.length === 0) {
      try {
        await run(config.ffmpegBin, [
          '-v', 'error', '-nostdin',
          '-i', input,
          '-vf', `fps=2,${scale}`,
          '-frames:v', String(maxFrames),
          '-q:v', '4',
          '-y', path.join(dir, 'seq%02d.jpg')
        ]);
      } catch (e) {
        throw toolError('ffmpeg failed', e);
      }

      const names = (await fs.readdir(dir)).filter((n) => /^seq\d+\.jpg$/.test(n)).sort();
      for (const n of names) {
        const f = await readFrame(path.join(dir, n));
        if (f) frames.push(f);
      }
    }

    if (frames.length === 0) throw new Error('ffmpeg produced no frames.');
    return frames;
  });
}

/** Animated sticker (.tgs = gzipped Lottie) -> PNG frames, via tools/tgs_frames.py (rlottie). */
async function tgsFrames(buf, maxFrames) {
  return withTempDir(async (dir) => {
    const input = path.join(dir, 'input.tgs');
    await fs.writeFile(input, buf);

    try {
      await run(config.pythonBin, [
        TGS_SCRIPT,
        input,
        dir,
        String(maxFrames),
        String(config.frameMaxSide)
      ]);
    } catch (e) {
      throw toolError('TGS render failed', e);
    }

    const names = (await fs.readdir(dir)).filter((n) => /^frame_\d+\.png$/.test(n)).sort();
    const frames = [];

    for (const n of names) {
      const b = await fs.readFile(path.join(dir, n));
      if (b.length > 0) frames.push({ buf: b, mime: 'image/png' });
    }

    if (frames.length === 0) throw new Error('TGS renderer produced no frames.');
    return frames;
  });
}

/**
 * Turns any Telegram media file into a list of still images the moderation API accepts.
 * Videos / GIFs / animated and video stickers are split into several frames.
 */
export async function extractFrames(buf, { maxFrames = config.maxFrames } = {}) {
  const kind = sniff(buf);

  const stillMime =
    kind === 'jpeg' ? 'image/jpeg' :
    kind === 'png' ? 'image/png' :
    kind === 'webp' && !isAnimatedWebp(buf) ? 'image/webp' :
    null;

  if (stillMime) {
    if (buf.length <= MAX_STILL_BYTES) return [{ buf, mime: stillMime }];
    return ffmpegFrames(buf, 1);
  }

  if (kind === 'tgs') return tgsFrames(buf, maxFrames);

  // gif, mp4, webm, animated webp and anything else ffmpeg understands
  return ffmpegFrames(buf, maxFrames);
}
