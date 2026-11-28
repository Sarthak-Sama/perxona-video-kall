import { mkdir, writeFile } from 'node:fs/promises';
import { createSynthesizer, TTS_OUTPUT_FORMAT } from '../server/tts.js';

const variants = [
  { name: 'flash-ja', model: 'eleven_flash_v2_5', languageCode: 'ja' },
  { name: 'flash-auto', model: 'eleven_flash_v2_5', languageCode: null },
  { name: 'v4-turbo', model: 'eleven_v4_turbo', languageCode: 'ja' },
];
const sentences = [
  'こんにちは。今日は一緒に話せてうれしいです。',
  '来週の金曜日、渋谷でコーヒーでも飲みませんか？',
];

async function run() {
  if (!process.env.ELEVENLABS_API_KEY || !process.env.ELEVEN_VOICE_ID) {
    throw new Error('Set ELEVENLABS_API_KEY and the cloned ELEVEN_VOICE_ID in .env before running the probe.');
  }

  const out = new URL('./out/', import.meta.url);
  await mkdir(out, { recursive: true });
  const synthesize = createSynthesizer();
  console.log(`Comparing ${variants.length} configurations at ${TTS_OUTPUT_FORMAT}`);
  for (const { name, model, languageCode } of variants) {
    for (const [index, text] of sentences.entries()) {
      const base = `${name}-${index + 1}`;
      const start = performance.now();
      try {
        const { mp3Buffer, align, durMs, alignment, normalizedAlignment } =
          await synthesize({ text, lang: 'ja', model, languageCode, timeoutMs: 10_000 });
        const latencyMs = Math.round(performance.now() - start);
        const bytes = mp3Buffer.byteLength;
        const metadata = {
          text, model, languageCode, latencyMs, bytes, dur: durMs, align, alignment,
          normalized_alignment: normalizedAlignment,
        };
        await Promise.all([
          writeFile(new URL(`${base}.mp3`, out), mp3Buffer),
          writeFile(new URL(`${base}.json`, out), JSON.stringify(metadata, null, 2) + '\n'),
        ]);
        console.log(`${base.padEnd(14)} ${latencyMs} ms, ${bytes} bytes, ${durMs} ms audio, ${align?.characters.length ?? 0} aligned characters`);
      } catch (error) {
        process.exitCode = 1;
        console.error(`${base.padEnd(14)} ${error.message}`);
      }
    }
  }
}

run().catch((error) => {
  process.exitCode = 1;
  console.error(error.message);
});
