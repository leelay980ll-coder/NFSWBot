import { execFile } from 'node:child_process';
import { config, validateConfig } from './config.js';
import { api } from './telegram.js';
import { moderate } from './openai.js';
import { shortError } from './util.js';

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 20000 }, (err, stdout, stderr) =>
      err ? reject(new Error(String(stderr || err.message).trim().split('\n').pop())) : resolve(String(stdout))
    );
  });
}

/** `npm run check` - verifies the VPS is ready, without starting the bot. */
export async function selfCheck() {
  let failed = 0;

  const step = async (name, fn) => {
    try {
      const detail = await fn();
      console.log(`  ✓ ${name}${detail ? ` - ${detail}` : ''}`);
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name} - ${shortError(e, 200)}`);
    }
  };

  console.log('NSFW Guard Bot - self check\n');

  await step('Node.js >= 22.13', async () => {
    const [maj, min] = process.versions.node.split('.').map(Number);
    if (maj < 22 || (maj === 22 && min < 13)) throw new Error(`found ${process.version}`);
    return process.version;
  });

  await step('.env values', async () => {
    const errors = validateConfig();
    if (errors.length) throw new Error(errors.join(' '));
  });

  await step('ffmpeg', async () => (await run(config.ffmpegBin, ['-version'])).split('\n')[0]);
  await step('ffprobe', async () => (await run(config.ffprobeBin, ['-version'])).split('\n')[0]);

  await step('rlottie (animated stickers)', async () => {
    await run(config.pythonBin, ['-c', 'import rlottie_python, PIL']);
    return config.pythonBin;
  });

  await step('Telegram bot token', async () => {
    const me = await api.getMe();
    return `@${me.username}`;
  });

  await step('OpenAI moderation key', async () => {
    await moderate({ text: 'hello' });
  });

  console.log(failed === 0 ? '\nAll good.' : `\n${failed} problem(s) found.`);
  return failed === 0;
}
