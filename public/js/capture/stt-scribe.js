import { openMic } from './mic.js';

const SCRIBE_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
const DEFAULT_VAD_SECONDS = 0.45;
const RETRY_DELAYS = [1000, 2000, 4000, 6000];
const MAX_BUFFER_BYTES = 64 * 1024;
const STABLE_CONNECTION_MS = 10_000;
const SENTENCE_END = /[.!?。！？]["'”’」』）)]*$/u;

const TERMINAL_ERRORS = {
  auth_error: 'Scribe rejected the transcription token.',
  quota_exceeded: 'The ElevenLabs transcription quota was reached.',
  unaccepted_terms: 'The ElevenLabs account must accept the Scribe terms.',
  input_error: 'Scribe rejected the microphone audio format.',
  invalid_request: 'Scribe rejected the transcription settings.',
  chunk_size_exceeded: 'Scribe rejected the microphone audio chunk size.',
};
const RETRYABLE_ERRORS = new Set([
  'error', 'transcriber_error', 'rate_limited', 'queue_overflow', 'resource_exhausted',
  'session_time_limit_exceeded', 'insufficient_audio_activity',
]);

function pause(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function getToken(scribeSession, signal) {
  const response = await fetch('/api/scribe-token', {
    headers: { Authorization: 'Bearer ' + scribeSession },
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || 'Could not get a Scribe transcription token.');
    error.terminal = response.status < 500 && response.status !== 429;
    throw error;
  }
  if (typeof payload.token !== 'string' || !payload.token) {
    throw new Error('The relay returned no Scribe transcription token.');
  }
  return payload.token;
}

function openScribe({ token, lang, vadSeconds, signal, onReady, onPartial, onCommit, setChunkHandler }) {
  const query = new URLSearchParams({
    token,
    model_id: 'scribe_v2_realtime',
    language_code: lang === 'ja' ? 'ja' : 'en',
    audio_format: 'pcm_16000',
    commit_strategy: 'vad',
    vad_silence_threshold_secs: String(vadSeconds),
  });
  const socket = new WebSocket(SCRIBE_URL + '?' + query);

  return new Promise((resolve) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let readyAt;
    let wantsCommit = false;
    let manualCommitEnd;
    let lastSound;
    let previousEnd = 0;

    function finish(message, terminal = false) {
      clearTimeout(handshake);
      listeners.abort();
      setChunkHandler(null);
      if (socket.readyState < WebSocket.CLOSING) socket.close();
      resolve({ message, terminal, stable: readyAt !== undefined && performance.now() - readyAt >= STABLE_CONNECTION_MS });
    }
    const handshake = setTimeout(() => finish('The Scribe connection timed out.'), 6000);
    signal.addEventListener('abort', () => finish('Microphone stopped.'), options);
    socket.addEventListener('close', () => finish('The Scribe connection closed.'), options);
    socket.addEventListener('error', () => finish('Could not connect to Scribe.'), options);

    function sendChunk(buffer, soundEnd) {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > MAX_BUFFER_BYTES) {
        finish('The Scribe audio uplink is too slow.');
        return;
      }
      if (soundEnd !== undefined) lastSound = soundEnd;
      const commit = wantsCommit;
      if (commit) {
        wantsCommit = false;
        manualCommitEnd = Math.max(previousEnd, lastSound ?? Date.now());
      }
      try {
        socket.send(JSON.stringify({
          message_type: 'input_audio_chunk',
          audio_base_64: btoa(String.fromCharCode(...new Uint8Array(buffer))),
          sample_rate: 16000,
          commit,
        }));
      } catch {
        finish('Could not send microphone audio to Scribe.');
      }
    }

    socket.addEventListener('message', ({ data }) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      const type = message?.message_type;
      const text = typeof message?.text === 'string' ? message.text.trim() : '';
      if (type === 'session_started' && readyAt === undefined) {
        clearTimeout(handshake);
        readyAt = performance.now();
        setChunkHandler(sendChunk);
        onReady();
      } else if (type === 'partial_transcript') {
        if (text.length >= 80 && SENTENCE_END.test(text) && manualCommitEnd === undefined) wantsCommit = true;
        onPartial(text);
      } else if (type === 'committed_transcript') {
        const tCommit = Date.now();
        const silenceMs = tCommit - lastSound;
        const vadMs = vadSeconds * 1000;
        // Use local mic energy when it falls inside a plausible VAD window.
        const enoughSilence = silenceMs >= Math.max(100, vadMs - 100);
        const recentSpeech = lastSound > previousEnd && silenceMs <= vadMs + 900;
        const estimatedEnd = tCommit - vadMs;
        const tEnd = manualCommitEnd ?? (enoughSilence && recentSpeech ? lastSound : estimatedEnd);
        wantsCommit = false;
        manualCommitEnd = undefined;
        if (text) {
          previousEnd = Math.min(tCommit, Math.max(previousEnd, Math.round(tEnd)));
          onCommit(text, { tEnd: previousEnd, tCommit, estimated: true });
        }
      } else if (type === 'commit_throttled') {
        manualCommitEnd = undefined;
      } else if (Object.hasOwn(TERMINAL_ERRORS, type)) {
        finish(TERMINAL_ERRORS[type], true);
      } else if (RETRYABLE_ERRORS.has(type) || typeof message?.error === 'string') {
        finish('Scribe interrupted the transcription.');
      }
    }, options);
  });
}

export async function startStt({
  lang = 'en', scribeSession, vadSeconds, signal, onPartial = () => {}, onCommit = () => {}, onStatus = () => {},
} = {}) {
  signal?.throwIfAborted();
  if (!scribeSession) throw new Error('Join the relay with microphone capture enabled to use Scribe.');
  if (!Number.isFinite(vadSeconds) || vadSeconds < 0.192 || vadSeconds > 3) vadSeconds = DEFAULT_VAD_SECONDS;

  const controller = new AbortController();
  const lifetime = controller.signal;
  const ready = Promise.withResolvers();
  let chunkHandler;
  let started = false;

  function stop() {
    signal?.removeEventListener('abort', stop);
    controller.abort();
    ready.reject(lifetime.reason);
  }
  signal?.addEventListener('abort', stop, { once: true });

  function fail(error) {
    if (lifetime.aborted) return;
    if (!started) ready.reject(error);
    stop();
    if (started) onStatus(error.message);
  }

  async function run() {
    await openMic({
      signal: lifetime,
      onChunk: (...args) => chunkHandler?.(...args),
      onError: fail,
    });
    onStatus('Connecting to Scribe…');
    let retries = 0;
    while (!lifetime.aborted) {
      let result;
      try {
        const token = await getToken(scribeSession, lifetime);
        lifetime.throwIfAborted();
        result = await openScribe({
          token, lang, vadSeconds, signal: lifetime, onPartial, onCommit,
          setChunkHandler(handler) { chunkHandler = handler; },
          onReady() {
            started = true;
            ready.resolve(stop);
            onStatus('Microphone live · Scribe');
          },
        });
      } catch (error) {
        result = { message: error.message, terminal: error.terminal };
      }
      if (lifetime.aborted) return;
      if (started) onPartial('');
      if (result.stable) retries = 0;
      if (result.terminal || retries === RETRY_DELAYS.length) throw new Error(result.message);
      onStatus('Reconnecting to Scribe…');
      await pause(RETRY_DELAYS[retries], lifetime);
      retries += 1;
    }
  }

  void run().catch(fail);
  return ready.promise;
}
