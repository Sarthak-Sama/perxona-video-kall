const MAX_RESTARTS = 4;
const SPEECH_ERRORS = {
  'audio-capture': 'The browser could not access the microphone.',
  'language-not-supported': 'The browser speech recognition service does not support this language.',
  'not-allowed': 'Browser speech recognition needs microphone permission.',
  'service-not-allowed': 'Browser speech recognition is unavailable.',
};

export async function startStt({
  lang = 'en', signal, onPartial = () => {}, onCommit = () => {}, onStatus = () => {},
} = {}) {
  signal?.throwIfAborted();
  const SpeechRecognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  if (!SpeechRecognition) throw new Error('Web Speech recognition is unavailable in this browser.');

  const recognition = new SpeechRecognition();
  recognition.lang = lang === 'ja' ? 'ja-JP' : 'en-US';
  recognition.continuous = true;
  recognition.interimResults = true;

  let stopped = false;
  let restartTimer;
  let failures = 0;
  let lastFinalIndex = -1;
  let speechEnd;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(restartTimer);
    signal?.removeEventListener('abort', stop);
    recognition.onstart = recognition.onspeechstart = recognition.onspeechend = null;
    recognition.onresult = recognition.onerror = recognition.onend = null;
    recognition.abort();
  }
  signal?.addEventListener('abort', stop, { once: true });

  function fail(message) {
    stop();
    onStatus(message);
  }

  function begin() {
    lastFinalIndex = -1;
    speechEnd = undefined;
    recognition.start();
  }

  recognition.onstart = () => onStatus('Microphone live · Web Speech');
  recognition.onspeechstart = () => { speechEnd = undefined; };
  recognition.onspeechend = () => { speechEnd = Date.now(); };
  recognition.onresult = ({ results, resultIndex }) => {
    failures = 0;
    const interim = [];
    for (let index = resultIndex; index < results.length; index += 1) {
      const result = results[index];
      const text = result[0]?.transcript.trim();
      if (!result.isFinal) {
        if (text) interim.push(text);
      } else if (index > lastFinalIndex) {
        lastFinalIndex = index;
        if (text) {
          const tCommit = Date.now();
          const tEnd = speechEnd && tCommit - speechEnd <= 2500 ? speechEnd : tCommit;
          speechEnd = undefined;
          onCommit(text, { tEnd, tCommit, estimated: true });
          if (stopped) return;
        }
      }
    }
    onPartial(interim.join(' '));
  };

  recognition.onerror = ({ error }) => {
    if (Object.hasOwn(SPEECH_ERRORS, error)) fail(SPEECH_ERRORS[error]);
    else if (error !== 'no-speech') failures += 1;
  };

  recognition.onend = () => {
    onPartial('');
    if (failures > MAX_RESTARTS) {
      fail('The browser speech recognition service stopped responding.');
      return;
    }
    if (failures) onStatus('Restarting browser speech recognition…');
    if (stopped) return;
    restartTimer = setTimeout(() => {
      try {
        begin();
      } catch (error) {
        fail(error.message || 'Could not restart browser speech recognition.');
      }
    }, 250 * 2 ** failures);
  };

  try {
    begin();
  } catch (error) {
    stop();
    throw error;
  }

  return stop;
}
