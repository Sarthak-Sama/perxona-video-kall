const ELEMENT_NAME = 'sv-presenter';
const LOAD_TIMEOUT_MS = 25_000;
const engineLoads = new Map();

function loadEngine(configuredUrl) {
  if (customElements.get(ELEMENT_NAME)) return Promise.resolve();
  const url = new URL(configuredUrl, document.baseURI);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  const allowed = (url.protocol === 'https:' && (url.hostname === 'cdn.perxona.ai' || local))
    || (url.protocol === 'http:' && local);
  if (!allowed) throw new Error('Presenter engine URL is outside the allowed hosts');
  const href = url.href;
  if (!engineLoads.has(href)) {
    const loading = import(href)
      .then(() => customElements.whenDefined(ELEMENT_NAME))
      .catch((error) => {
        engineLoads.delete(href);
        throw error;
      });
    engineLoads.set(href, loading);
  }
  return engineLoads.get(href);
}

async function fetchConnectKey() {
  const response = await fetch('/api/connect-key');
  if (!response.ok) throw new Error(`Presenter key request failed (${response.status})`);
  const { connect_key: key } = await response.json();
  if (!key) throw new Error('Presenter key is missing');
  return key;
}

export function createPresenter(container, config = {}) {
  let current;
  let connectKey;
  let failure;
  let listening = false;
  let thinking = false;
  let unlockRequested = false;

  function invoke(element, method, ...args) {
    try {
      return element?.[method]?.(...args);
    } catch {
      return undefined;
    }
  }

  async function resume(element) {
    try {
      await invoke(element, 'resumeAudioPlayback');
    } catch {
      // Local Web Audio is unlocked independently and still plays the call.
    }
  }

  function getConnectKey() {
    connectKey ??= fetchConnectKey().catch((error) => {
      connectKey = undefined;
      throw error;
    });
    return connectKey;
  }

  function applyCameraAndState(element) {
    invoke(element, 'updateCameraAngle', 'halfbody');
    invoke(element, 'setListening', listening);
    invoke(element, 'setThinking', thinking);
  }

  async function load(attempt) {
    const [key] = await Promise.all([getConnectKey(), loadEngine(config.presenterUrl)]);
    if (attempt !== current) return false;
    const element = document.createElement(ELEMENT_NAME);
    attempt.element = element;
    Object.assign(element.style, { display: 'block', width: '100%', height: '100%' });
    const stageReady = new Promise((resolve, reject) => {
      element.addEventListener('PRESENTER_STATUS', (event) => {
        if (attempt !== current) return;
        if (event.detail?.status === 'Ready') resolve();
        if (event.detail?.status === 'Failed') {
          attempt.ready = false;
          failure = event.detail.message || 'Perxona could not initialize the avatar';
          reject(new Error(failure));
        }
      });
      element.addEventListener('CONNECT_KEY_REJECTED', () => {
        if (attempt !== current) return;
        attempt.ready = false;
        failure = 'Perxona rejected the Connect key';
        reject(new Error(failure));
      });
    });
    container.append(element);
    if (unlockRequested) void resume(element);
    await Promise.all([
      stageReady,
      Promise.resolve().then(() => element.initializeWithConnectKey(key, {
        avatarId: attempt.avatarId || undefined,
        sceneId: config.sceneId || undefined,
        voiceId: config.voiceId || undefined,
      })),
    ]);
    if (attempt !== current || failure) return false;
    attempt.ready = true;
    applyCameraAndState(element);
    return true;
  }

  function init(avatarId = config.avatarId) {
    const target = avatarId || config.avatarId || '';
    if (!config.presenterUrl || !container || config.presenterEnabled === false) {
      return Promise.resolve(false);
    }
    if (current?.avatarId === target && !failure) return current.readyPromise;
    current?.element?.remove();
    const attempt = { avatarId: target, ready: false };
    current = attempt;
    failure = undefined;
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Perxona avatar loading timed out')), LOAD_TIMEOUT_MS);
    });
    attempt.readyPromise = Promise.race([load(attempt), deadline]).catch((error) => {
      if (attempt === current) {
        failure = error?.message || 'Perxona could not initialize the avatar';
        current = undefined;
        attempt.element?.remove();
      }
      return false;
    }).finally(() => clearTimeout(timeout));
    return attempt.readyPromise;
  }

  function visual(method, ...args) {
    if (current?.ready) return invoke(current.element, method, ...args);
  }

  return {
    init,
    preload() { return init(config.avatarId); },
    unlock() {
      unlockRequested = true;
      return resume(current?.element);
    },
    get ready() { return current?.ready === true; },
    get element() { return current?.ready ? current.element : null; },
    get error() { return failure; },
    setListening(on) {
      listening = Boolean(on);
      visual('setListening', listening);
    },
    setThinking(on) {
      thinking = Boolean(on);
      visual('setThinking', thinking);
    },
    muteAudio(muted) { visual('muteAudio', muted); },
    setExpressionWeight(name, weight) { visual('setExpressionWeight', name, weight); },
  };
}
