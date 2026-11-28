import { createLipSync } from './lipsync.js';
import { createPresenter } from './presenter.js';

const $ = (selector) => document.querySelector(selector);
const names = {
  direct: 'Perxona Direct',
  withAudio: 'Perxona With Audio',
  local: 'Local Web Audio',
};
const buttons = [...document.querySelectorAll('[data-method]')];
let presenter;
let active;
let loadingAvatar = false;
let nodMotionId;
let playableAvatar = false;
const lipSync = createLipSync({
  muteAudio: (muted) => presenter?.muteAudio(muted),
  setExpressionWeight: (name, weight) => presenter?.setExpressionWeight(name, weight),
  setThinking: (on) => presenter?.setThinking(on),
});

function updateButtons() {
  const hasAudio = $('#audio-file').files.length || $('#probe-url').value.trim();
  for (const button of buttons) {
    button.disabled = Boolean(active || !hasAudio || (button.dataset.method !== 'local' && !playableAvatar));
  }
  $('#avatar-retry').disabled = Boolean(active || loadingAvatar);
  $('#catalog-nod').disabled = Boolean(active || !playableAvatar);
  $('#stop').disabled = !active;
}

async function preloadAvatar() {
  loadingAvatar = true;
  $('#avatar-status').textContent = 'Loading avatar assets…';
  updateButtons();
  playableAvatar = await presenter.preload();
  loadingAvatar = false;
  $('#avatar-status').textContent = playableAvatar
    ? 'Avatar ready'
    : presenter.error || 'Perxona is unavailable. Local playback is available.';
  $('#avatar-retry').hidden = playableAvatar;
  updateButtons();
}

async function fetchConfig() {
  try {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error(`Configuration request returned ${response.status}`);
    const config = await response.json();
    nodMotionId = config.nodMotionId;
    $('#catalog-nod').hidden = !nodMotionId;
    presenter = createPresenter($('#stage'), config);
    await preloadAvatar();
  } catch (error) {
    $('#avatar-status').textContent = `${error.message}. Local playback is available.`;
    $('#avatar-retry').hidden = false;
  }
}

async function readClip(signal) {
  const audioFile = $('#audio-file').files[0];
  const alignmentFile = $('#alignment-file').files[0];
  const typedText = $('#spoken-text').value.trim();
  const probe = $('#probe-url').value.trim();
  let bytes;
  let metadata = {};

  if (audioFile) {
    bytes = await audioFile.arrayBuffer();
  } else {
    const audioUrl = new URL(probe, location.href);
    const response = await fetch(audioUrl, { signal });
    if (!response.ok) throw new Error(`Could not load probe MP3 (${response.status})`);
    bytes = await response.arrayBuffer();
    if (!alignmentFile) {
      const jsonUrl = new URL(audioUrl);
      jsonUrl.pathname = jsonUrl.pathname.replace(/\.mp3$/i, '') + '.json';
      const alignmentResponse = await fetch(jsonUrl, { signal });
      if (alignmentResponse.ok) metadata = await alignmentResponse.json();
    }
  }

  if (alignmentFile) metadata = JSON.parse(await alignmentFile.text());
  signal.throwIfAborted();
  const align = metadata.align ?? metadata.alignment ?? metadata.normalized_alignment ?? metadata;
  const text = typedText || metadata.text || align.characters?.join('') || '';
  return { bytes, text, align, dur: metadata.dur };
}

function playPerxona(method, element, { bytes, text, dur }, signal, onStart) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      clearTimeout(timeout);
      element.removeEventListener('PERFORMANCE_START', started);
      element.removeEventListener('PERFORMANCE_END', ended);
      signal.removeEventListener('abort', stopped);
      if (error) reject(error);
      else resolve();
    }
    const started = () => onStart(performance.timeOrigin + performance.now());
    const ended = () => finish();
    const stopped = () => finish();
    const timeout = setTimeout(() => {
      finish(new Error('Timed out waiting for the Perxona playback end event'));
      element.interruptPresentation?.();
    }, Math.max(60_000, (dur || 0) + 30_000));

    element.addEventListener('PERFORMANCE_START', started, { once: true });
    element.addEventListener('PERFORMANCE_END', ended, { once: true });
    signal.addEventListener('abort', stopped, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return method === 'direct'
        ? element.presentDirect({
          audio: bytes.slice(0),
          displayText: text,
          presentationScript: text,
          motions: [],
        })
        : element.presentWithAudio(bytes.slice(0), text);
    }).then((result) => {
      if (!result?.success) throw new Error(result?.message || result?.code || 'Perxona refused playback');
    }).catch(finish);
  });
}

function showResult(method, requestedAt, startedAt, mouthAt, error, cancelled) {
  const resources = performance.getEntriesByType('resource')
    .filter((entry) => entry.startTime >= requestedAt && !entry.name.startsWith('blob:'));
  const urls = resources.map(({ name, initiatorType }) => {
    const url = new URL(name);
    return `${initiatorType} ${url.origin}${url.pathname}`;
  });
  const onset = startedAt === undefined
    ? 'no onset observed'
    : `${Math.round(startedAt - performance.timeOrigin - requestedAt)} ms to onset`;
  const mouth = mouthAt === undefined || startedAt === undefined
    ? ''
    : `, mouth command ${Math.round(mouthAt - startedAt)} ms relative to estimated audio output`;
  const state = error ? ` • ${error.message}` : cancelled ? ' • stopped' : '';
  const row = document.createElement('li');
  row.textContent = `${names[method]}: ${onset}${mouth} • ${urls.length} completed Resource Timing entries${state}`;
  if (urls.length) {
    const details = document.createElement('ul');
    for (const url of urls) {
      const item = document.createElement('li');
      item.textContent = url;
      details.append(item);
    }
    row.append(details);
  }
  $('#runs').prepend(row);
}

async function play(method) {
  const controller = new AbortController();
  active = controller;
  const { signal } = controller;
  let requestedAt;
  let startedAt;
  let mouthAt;
  let resultError;
  updateButtons();
  $('#onset').textContent = 'Loading clip…';
  try {
    const unlocked = method === 'local' ? lipSync.unlock() : presenter.unlock();
    const clip = await readClip(signal);
    if (method !== 'local' && !presenter.ready) throw new Error('Perxona avatar is unavailable');
    if (method === 'withAudio' && !clip.text) throw new Error('Enter the spoken text for With Audio');
    await unlocked;
    signal.throwIfAborted();
    requestedAt = performance.now();
    $('#onset').textContent = `Starting ${names[method]}…`;

    const onStart = (timestamp) => {
      startedAt = timestamp;
      const elapsed = Math.round(timestamp - performance.timeOrigin - requestedAt);
      $('#onset').textContent = `${names[method]} onset · ${elapsed} ms`;
    };
    if (method === 'local') {
      await lipSync.speak(clip.bytes, {
        ...clip,
        onStart,
        onMouth: (timestamp) => {
          if (presenter?.ready) mouthAt = timestamp;
        },
      });
    } else {
      presenter.muteAudio(false);
      await playPerxona(method, presenter.element, clip, signal, onStart);
    }
    $('#onset').textContent = signal.aborted ? 'Stopped.' : 'Playback finished.';
  } catch (error) {
    if (signal.aborted) $('#onset').textContent = 'Stopped.';
    else {
      resultError = error;
      $('#onset').textContent = error.message;
    }
  } finally {
    if (requestedAt !== undefined) {
      showResult(method, requestedAt, startedAt, mouthAt, resultError, signal.aborted);
    }
    active = undefined;
    updateButtons();
  }
}

for (const button of buttons) {
  button.addEventListener('click', () => void play(button.dataset.method));
}
$('#audio-file').addEventListener('change', updateButtons);
$('#probe-url').addEventListener('input', updateButtons);
$('#avatar-retry').addEventListener('click', () => {
  if (presenter) void preloadAvatar();
  else void fetchConfig();
});
$('#catalog-nod').addEventListener('click', async () => {
  const element = presenter.element;
  if (!element || !nodMotionId) return;
  try {
    const result = await element.playMotion(nodMotionId);
    $('#onset').textContent = result.success
      ? 'Catalog nod requested. Inspect the Network panel for motion requests.'
      : result.message || result.code;
  } catch (error) {
    $('#onset').textContent = error.message;
  }
});
$('#stop').addEventListener('click', () => {
  active?.abort();
  lipSync.stop();
  presenter?.element?.interruptPresentation?.();
});
void fetchConfig();
