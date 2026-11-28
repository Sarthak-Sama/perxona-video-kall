import { createNet } from '../net.js';
import { startStt as startScribe } from './stt-scribe.js';
import { startStt as startWebSpeech } from './stt-webspeech.js';

const byId = (id) => document.getElementById(id);
const form = byId('capture');
const engine = byId('engine');
const language = byId('language');
const start = byId('start');
const stop = byId('stop');
const status = byId('status');
const partial = byId('partial');
const commits = byId('commits');
let active;

if (new URLSearchParams(location.search).get('stt') === 'webspeech') engine.value = 'webspeech';

function joinRelay(net, lang, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('The relay did not confirm the test room.')), 5000);
    const unsubscribe = net.onMessage((message) => {
      if (message.t === 'joined') finish(null, message.scribeSession);
      if (message.t === 'error') finish(new Error(message.message || 'Could not join the test room.'));
    });
    const unsubscribeState = net.onState((state) => {
      if (state === 'closed') finish(new Error('The relay disconnected.'));
    });
    const abort = () => finish(signal.reason);
    signal.addEventListener('abort', abort, { once: true });

    function finish(error, scribeSession) {
      clearTimeout(timer);
      unsubscribe();
      unsubscribeState();
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(scribeSession);
    }

    if (!net.send({
      t: 'join',
      room: 'capture-' + crypto.randomUUID().slice(0, 12),
      name: 'Capture test',
      lang,
      listenLang: lang === 'en' ? 'ja' : 'en',
      capture: true,
    })) finish(new Error('Could not join the test room.'));
  });
}

function stopCapture(message = 'Microphone stopped.') {
  const session = active;
  active = null;
  session?.controller.abort();
  session?.net?.close();
  partial.textContent = '—';
  status.textContent = message;
  engine.disabled = language.disabled = start.disabled = false;
  stop.disabled = true;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (active) return;

  const scribe = engine.value === 'scribe';
  const lang = language.value;
  const controller = new AbortController();
  const { signal } = controller;
  const net = scribe ? createNet() : undefined;
  const session = { controller, net };
  active = session;
  status.textContent = 'Starting microphone…';
  engine.disabled = language.disabled = start.disabled = true;
  stop.disabled = false;
  commits.replaceChildren();

  try {
    let scribeSession;
    let vadSeconds;
    if (net) {
      const config = fetch('/api/config', { signal }).then((response) => response.json()).catch(() => ({}));
      await net.connect();
      signal.throwIfAborted();
      scribeSession = await joinRelay(net, lang, signal);
      ({ scribeVadSeconds: vadSeconds } = await config);
      signal.throwIfAborted();
      net.onState((state) => {
        if (state === 'closed' && active === session) stopCapture('The relay disconnected.');
      });
    }

    const startStt = scribe ? startScribe : startWebSpeech;
    await startStt({
      lang, scribeSession, vadSeconds, signal,
      onStatus(message) { status.textContent = message; },
      onPartial(text) {
        partial.textContent = text || '—';
        if (text) console.info('Partial transcript', text);
      },
      onCommit(text, timing) {
        partial.textContent = '—';
        const row = document.createElement('li');
        const time = document.createElement('small');
        time.textContent = (timing.tCommit - timing.tEnd) + ' ms to commit' + (timing.estimated ? ' (estimated)' : '');
        row.append(text, time);
        commits.append(row);
        console.info('Committed transcript', text, timing);
      },
    });
  } catch (error) {
    if (!signal.aborted) stopCapture(error.message || 'Could not start the microphone.');
  }
});

stop.addEventListener('click', () => stopCapture());
window.addEventListener('pagehide', () => stopCapture());
