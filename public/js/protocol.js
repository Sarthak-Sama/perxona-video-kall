// The browser copy at public/js/protocol.js is identical.
export const WS_PATH = '/ws';
export const LANGUAGES = Object.freeze({ en: 'English', ja: 'Japanese' });
export const EMOTIONS = Object.freeze(['neutral', 'happy', 'thinking', 'nod']);
export const SIM_RATES = Object.freeze([0, 256, 128, 64, 32]);
export const MAX_UTTERANCE_CHARS = 480;
export const MAX_UTTERANCE_ID = 0xffffffff;
export const ROOM_PATTERN = /^[a-z0-9-]{1,40}$/i;
export const PARTIAL_INTERVAL_MS = 500;
export const FRAME_OVERHEAD_BYTES = 6;
export const AUDIO_HEADER_BYTES = 4;

// Echo the relay's peer.pairId on partial and utt to scope speech to that pairing.

export function parseMessage(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value.t === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function validId(id) {
  return Number.isInteger(id) && id > 0 && id <= MAX_UTTERANCE_ID;
}

// Binary speech frame: big-endian uint32 utterance id followed by a complete MP3.
export function encodeAudioFrame(id, audio) {
  if (!validId(id) || !audio.byteLength) throw new TypeError('Invalid audio frame');
  const frame = new Uint8Array(AUDIO_HEADER_BYTES + audio.byteLength);
  new DataView(frame.buffer).setUint32(0, id);
  frame.set(audio, AUDIO_HEADER_BYTES);
  return frame;
}

export function decodeAudioFrame(frame) {
  if (!(frame instanceof ArrayBuffer) || frame.byteLength <= AUDIO_HEADER_BYTES) return null;
  const id = new DataView(frame).getUint32(0);
  return validId(id) ? { id, audio: frame.slice(AUDIO_HEADER_BYTES) } : null;
}
