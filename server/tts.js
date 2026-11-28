import { elevenPost } from './eleven.js';

export const TTS_OUTPUT_FORMAT = 'mp3_22050_32';
const MP3_BYTES_PER_MS = 4; // 32 kbps
const MAX_AUDIO_BYTES = 256 * 1024;
const MAX_ALIGNMENT_CHARACTERS = 1200;

function validAlignment(alignment) {
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } =
    alignment ?? {};
  if (!Array.isArray(characters) || !characters.length || characters.length > MAX_ALIGNMENT_CHARACTERS) {
    return null;
  }
  if (!Array.isArray(starts) || !Array.isArray(ends) ||
      characters.length !== starts.length || characters.length !== ends.length) return null;

  const valid = characters.every((character, index) =>
    typeof character === 'string' && character.length <= 8 &&
    Number.isFinite(starts[index]) && starts[index] >= 0 &&
    Number.isFinite(ends[index]) && ends[index] >= starts[index]);
  return valid ? { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } : null;
}

export function createSynthesizer(env = process.env) {
  const defaultModel = env.ELEVEN_MODEL || 'eleven_flash_v2_5';
  const forceLanguage = env.ELEVEN_FORCE_LANGUAGE !== 'false';

  return async function synthesize({ text, lang, model = defaultModel, languageCode, signal, timeoutMs = 3000 }) {
    const voiceId = env.ELEVEN_VOICE_ID;
    if (!voiceId) throw new Error('ELEVEN_VOICE_ID is missing.');
    const language = languageCode === undefined ? (forceLanguage ? lang : null) : languageCode;
    const path = `/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=${TTS_OUTPUT_FORMAT}`;
    const payload = await elevenPost(path, {
      key: env.ELEVENLABS_API_KEY,
      signal,
      timeoutMs,
      body: { text, model_id: model, ...(language && { language_code: language }) },
    });
    if (typeof payload.audio_base64 !== 'string') throw new Error('ElevenLabs response has no audio.');
    const mp3Buffer = Buffer.from(payload.audio_base64, 'base64');
    if (!mp3Buffer.length || mp3Buffer.length > MAX_AUDIO_BYTES) throw new Error('Invalid ElevenLabs audio length.');

    const alignment = validAlignment(payload.alignment);
    const normalizedAlignment = validAlignment(payload.normalized_alignment);
    const align = normalizedAlignment ?? alignment;
    // Character timing ends at the final aligned sound. A CBR estimate also covers the trailing audio.
    const endMs = align ? Math.max(...align.character_end_times_seconds) * 1000 : 0;
    const durMs = Math.ceil(Math.max(endMs, mp3Buffer.length / MP3_BYTES_PER_MS));
    return { mp3Buffer, align, durMs, alignment, normalizedAlignment };
  };
}
