import { createLipSync } from './avatar/lipsync.js';
import { createPresenter } from './avatar/presenter.js';
import { createPlaybackQueue } from './avatar/queue.js';
import { startStt as startScribe } from './capture/stt-scribe.js';
import { startStt as startWebSpeech } from './capture/stt-webspeech.js';
import { createNet } from './net.js';
import { MAX_UTTERANCE_CHARS, PARTIAL_INTERVAL_MS, validId } from './protocol.js';
import { hudLatency, mountHud } from './ui/hud.js';
import { mountConversation } from './ui/conversation.js';
import { mountJoin } from './ui/join.js';

const byId = (id) => document.getElementById(id);
const stage = byId('stage');
const avatar = byId('avatar');
const avatarStatus = byId('avatar-status');
const callStatus = byId('call-status');
const micStatus = byId('mic-status');
const peerName = byId('peer-name');
const placeholder = byId('stage-placeholder');
const caption = byId('caption');
const leave = byId('leave');
const audioResume = byId('audio-resume');
const net = createNet();
const webspeech = new URLSearchParams(location.search).get('stt') === 'webspeech';

let call;
let presenter;
let readyAvatarId;
let avatarGeneration = 0;
let pendingJoin;
let speakingTimer;
let showingSpeech = false;
let playbackEpoch = 0;
let peerPhase = 'idle';
const pendingAudio = new Map();
const localPlayback = createLipSync({
  setExpressionWeight: (...args) => presenter?.setExpressionWeight?.(...args),
  muteAudio: (on) => presenter?.muteAudio?.(on),
  setThinking: (on) => presenter?.setThinking(on),
});
const join = mountJoin(byId('join'), beginCall);
const hud = mountHud(byId('hud'), net);
const conversationPanel = byId('conversation');
const conversation = mountConversation(conversationPanel, {
  clarify(lineId) {
    if (!call?.peer || !net.send({ t: 'clarify', lineId, pairId: call.peer.pairId })) return;
    call.clarifying = true;
    stopQueuedAudio();
  },
  confirm(revision) {
    if (call?.peer) net.send({ t: 'confirm', revision, pairId: call.peer.pairId });
  },
});

function stopQueuedAudio() {
  playbackEpoch++;
  queue.clear();
  localPlayback.stop();
  pendingAudio.clear();
}

function show(element, text) {
  element.textContent = text || '';
  element.hidden = !text;
}

function animatePeer() {
  presenter?.setListening(!showingSpeech && peerPhase === 'listening');
  presenter?.setThinking(!showingSpeech && peerPhase === 'thinking');
}

function setPeerPhase(phase) {
  clearTimeout(speakingTimer);
  peerPhase = phase;
  animatePeer();
  if (phase === 'thinking') speakingTimer = setTimeout(() => {
    peerPhase = 'idle';
    animatePeer();
    if (call?.peer && !showingSpeech) show(callStatus, 'Connected');
  }, 5500);
}

const queue = createPlaybackQueue({
  async play({ audio, say, tReceived, receiverClockOffset }) {
    const session = call;
    const peer = session?.peer;
    if (!peer) return;
    const epoch = playbackEpoch;
    showingSpeech = true;
    let started = false;
    setPeerPhase('idle');
    try {
      await localPlayback.speak(audio, {
        ...say,
        onStart(timestamp) {
          if (call !== session || session.peer !== peer || epoch !== playbackEpoch) return;
          started = true;
          conversation.audio(say.lineId, 'playing');
          caption.lang = say.lang || session.options.listenLang;
          show(caption, say.text);
          show(callStatus, say.fallback ? 'Playing source text' : 'Playing translation');
          hudLatency({
            ...say.lat,
            tReceived,
            playStart: (Number.isFinite(timestamp) ? timestamp : Date.now()) + receiverClockOffset,
          });
        },
      });
      if (started && epoch === playbackEpoch) conversation.audio(say.lineId, 'played');
    } finally {
      if (call === session && session.peer === peer) {
        showingSpeech = false;
        animatePeer();
        if (peerPhase === 'idle') show(callStatus, 'Connected');
      }
    }
  },
  onDrop({ say }) { conversation.audio(say.lineId, 'skipped'); },
  onError(error, { say }) {
    conversation.audio(say.lineId, 'unavailable');
    console.warn('Speech playback failed', error.message);
    audioResume.hidden = error.name !== 'NotAllowedError';
    if (call?.peer) show(callStatus, 'Audio unavailable for this line');
  },
});

const config = fetch('/api/config')
  .then((response) => {
    if (!response.ok) throw new Error('Avatar configuration unavailable');
    return response.json();
  })
  .then((settings) => {
    join.setIdentities(settings.identities || []);
    if (settings.avatarId && settings.presenterUrl) {
      presenter = createPresenter(avatar, settings);
      // Start loading the default avatar before the caller joins.
      void prepareAvatar(settings.avatarId, true);
    }
    return settings;
  })
  .catch((error) => {
    console.warn(error.message);
    return {};
  });

async function prepareAvatar(avatarId, preload = false) {
  const generation = ++avatarGeneration;
  if (!preload && call?.peer) {
    call.peer.avatarId = avatarId;
    if (avatarId && presenter && readyAvatarId !== avatarId) show(avatarStatus, 'Loading avatar…');
  }
  let ready = false;
  try {
    ready = Boolean(avatarId && presenter && await (preload ? presenter.preload() : presenter.init(avatarId)));
  } catch (error) {
    console.warn('Avatar could not load', error.message);
  }
  if (generation !== avatarGeneration) return;
  readyAvatarId = ready ? avatarId : undefined;
  renderAvatar();
  animatePeer();
}

function renderAvatar() {
  const peer = call?.peer;
  const visible = Boolean(peer && readyAvatarId && readyAvatarId === peer.avatarId);
  stage.classList.toggle('has-avatar', visible);
  show(placeholder, call?.joined && !peer ? 'Waiting for the other caller' : '');
  if (peer) show(avatarStatus, visible ? 'Avatar ready' : 'Audio-only mode');
  else show(avatarStatus, '');
}

function unlockAudio() {
  // Both calls must start while the Join or Enable audio click is still active.
  const local = localPlayback.unlock();
  void presenter?.unlock().catch((error) => console.warn('Presenter audio locked', error.message));
  Promise.resolve(local).then(() => {
    audioResume.hidden = true;
  }, () => {
    audioResume.hidden = false;
  });
}

audioResume.addEventListener('click', unlockAudio);
leave.addEventListener('click', () => endCall());

function stopCapture(session) {
  session.captureAbort?.abort();
  session.stopCapture?.();
  session.captureAbort = undefined;
  session.stopCapture = undefined;
}

function showWaitingMic(session) {
  show(micStatus, session.options.capture ? 'Microphone starts when a caller joins' : 'Listen only');
}

function* splitUtterance(transcript, lang) {
  const text = transcript.trim();
  if (!text) return;
  if (text.length <= MAX_UTTERANCE_CHARS) {
    yield text;
    return;
  }

  // The relay counts UTF-16 units. Find a natural break before its limit.
  const [sentences, words, graphemes] = ['sentence', 'word', 'grapheme'].map((granularity) =>
    new Intl.Segmenter(lang, { granularity }).segment(text));
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + MAX_UTTERANCE_CHARS, text.length);
    if (end < text.length) {
      const wordBreak = words.containing(end).index;
      const firstUsefulEnd = start + MAX_UTTERANCE_CHARS / 2;
      const sentenceBreak = sentences.containing(end).index;
      const graphemeBreak = graphemes.containing(end).index;
      if (sentenceBreak >= firstUsefulEnd) end = sentenceBreak;
      else if (wordBreak > start) end = wordBreak;
      else if (graphemeBreak > start) end = graphemeBreak;
      // A single grapheme can exceed the limit. Keep surrogate pairs intact.
      else if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end -= 1;
    }
    const part = text.slice(start, end).trim();
    if (part) yield part;
    start = end;
  }
}

async function launchCapture(session, peer) {
  const { options } = session;
  if (!options.capture) return;
  const controller = new AbortController();
  session.captureAbort = controller;
  const isCurrentPeer = () => call === session && session.peer === peer && !controller.signal.aborted;
  show(micStatus, 'Starting microphone…');
  let lastPartial = -Infinity;
  try {
    const { scribeVadSeconds } = await config;
    if (!isCurrentPeer()) return;
    const startStt = webspeech ? startWebSpeech : startScribe;
    const stop = await startStt({
      lang: options.lang,
      scribeSession: session.scribeSession,
      vadSeconds: scribeVadSeconds,
      signal: controller.signal,
      onPartial(text) {
        const now = performance.now();
        if (!isCurrentPeer() || !text.trim() || now - lastPartial < PARTIAL_INTERVAL_MS) return;
        lastPartial = now;
        net.send({ t: 'partial', pairId: peer.pairId });
      },
      onCommit(text, timing = {}) {
        if (!isCurrentPeer()) return;
        const tCommit = timing.tCommit ?? Date.now();
        const timestamps = {
          tEnd: net.toServerTime(timing.tEnd ?? tCommit),
          tCommit: net.toServerTime(tCommit),
          estimated: timing.estimated ?? true,
        };
        for (const part of splitUtterance(text, options.lang)) {
          if (!net.send({ t: 'utt', pairId: peer.pairId, id: ++session.utteranceId, text: part, ...timestamps })) break;
        }
      },
      onStatus(message) {
        if (isCurrentPeer()) show(micStatus, message);
      },
    });
    if (!isCurrentPeer()) stop?.();
    else session.stopCapture = stop;
  } catch (error) {
    if (isCurrentPeer()) show(micStatus, error.message || 'Microphone unavailable');
  }
}

function joinRelay(session) {
  return net.connect().then(() => new Promise((resolve, reject) => {
    if (call !== session) {
      reject(new Error('Call ended'));
      return;
    }
    const timer = setTimeout(() => rejectJoin(new Error('The relay did not confirm your room.')), 5000);
    pendingJoin = {
      success(message) {
        clearTimeout(timer);
        pendingJoin = undefined;
        session.joined = true;
        session.reconnecting = false;
        session.scribeSession = message.scribeSession;
        session.utteranceId = 0;
        stage.classList.add('is-joined');
        byId('join').hidden = true;
        leave.hidden = false;
        conversationPanel.hidden = false;
        show(callStatus, 'In room ' + session.options.room);
        showWaitingMic(session);
        renderAvatar();
        resolve();
      },
      failure(error) {
        clearTimeout(timer);
        pendingJoin = undefined;
        reject(error);
      },
    };
    if (!net.send({ t: 'join', ...session.options, capture: session.options.capture && !webspeech })) {
      rejectJoin(new Error('Could not join the relay.'));
    }
  }));
}

function rejectJoin(error) {
  pendingJoin?.failure(error);
}

async function beginCall(options) {
  if (call) return;
  unlockAudio();
  const session = { options, joined: false, reconnecting: false, peer: null };
  call = session;
  conversation.clear();
  join.setBusy(true);
  join.setError('');
  hudLatency(null);
  try {
    await joinRelay(session);
  } catch (error) {
    if (call === session) endCall(error.message);
  } finally {
    if (!call || call === session) join.setBusy(false);
  }
}

function clearPeer(session) {
  session.peer = null;
  stopCapture(session);
  stopQueuedAudio();
  session.clarifying = false;
  conversation.clear({ keepAgreement: true });
  showingSpeech = false;
  setPeerPhase('idle');
  show(peerName, '');
  show(caption, '');
  if (call === session && session.joined) showWaitingMic(session);
  renderAvatar();
}

function endCall(reason = '') {
  const session = call;
  call = undefined;
  if (session) {
    clearTimeout(session.retryTimer);
    clearPeer(session);
  }
  rejectJoin(new Error('Call ended'));
  hud.resetSimulator();
  net.close();
  stage.classList.remove('is-joined');
  byId('join').hidden = false;
  leave.hidden = true;
  conversationPanel.hidden = !conversation.hasAgreement();
  audioResume.hidden = true;
  show(micStatus, '');
  show(callStatus, 'Ready to join');
  join.setError(reason);
}

async function reconnect(session) {
  if (call !== session || session.reconnecting) return;
  session.reconnecting = true;
  session.joined = false;
  clearPeer(session);
  show(callStatus, 'Reconnecting…');
  show(micStatus, '');
  // Keep the room and the microphone preference across short relay outages.
  for (const delay of [350, 1000, 2500]) {
    await new Promise((resolve) => { session.retryTimer = setTimeout(resolve, delay); });
    if (call !== session) return;
    try {
      await joinRelay(session);
      return;
    } catch {
      if (call !== session) return;
      net.close();
    }
  }
  if (call === session) endCall('The relay connection was lost. Join the room again.');
}

net.onState((state) => {
  if (state !== 'closed') return;
  rejectJoin(new Error('The relay disconnected.'));
  if (call?.joined) void reconnect(call);
});

net.onMessage((message) => {
  if (!call) return;
  if (message.t === 'joined') {
    pendingJoin?.success(message);
    return;
  }
  if (message.t === 'error') {
    if (pendingJoin) rejectJoin(new Error(message.message || 'The relay rejected this room.'));
    else if (message.direction === 'receive' && call.peer) {
      setPeerPhase('idle');
      show(callStatus, message.message || 'Translation audio unavailable for this line');
    } else if (message.message) {
      show(callStatus, message.message);
    }
    return;
  }
  if (!call.joined) return;
  if (message.t === 'peer') {
    if (message.state === 'left') {
      if (message.pairId !== undefined && message.pairId !== call.peer?.pairId) return;
      clearPeer(call);
      show(callStatus, 'Other caller left');
    } else if (message.state === 'joined') {
      const session = call;
      if (message.pairId !== undefined && message.pairId === session.peer?.pairId) return;
      if (session.peer) clearPeer(session);
      session.peer = message;
      conversation.clear();
      show(peerName, message.identityName && message.identityName !== 'Default avatar' ? message.name + ' · ' + message.identityName : message.name);
      show(callStatus, 'Connected');
      renderAvatar();
      void launchCapture(session, message);
      void config.then(({ avatarId }) => {
        if (call === session && session.peer === message) {
          void prepareAvatar(message.avatarId || avatarId);
        }
      });
    }
  } else if (message.t === 'speaking' && call.peer) {
    setPeerPhase(message.on ? 'listening' : 'thinking');
    if (!showingSpeech) show(callStatus, message.on ? 'Other caller is speaking…' : 'Translating…');
  } else if (call.peer?.pairId === message.pairId && call.peer) {
    if (message.t === 'caption') conversation.caption(message);
    if (message.t === 'lineAudio') conversation.audio(message.lineId, message.status);
    if (message.t === 'meeting') conversation.updateMeeting(message);
    if (message.t === 'clarification') {
      call.clarifying = false;
      stopQueuedAudio();
      conversation.clarification(message);
      show(caption, '');
      show(callStatus, 'Clarifying a line');
    }
    if (message.t !== 'say' || call.clarifying || !validId(message.id)) return;
    if (pendingAudio.size >= 8) pendingAudio.delete(pendingAudio.keys().next().value);
    pendingAudio.set(message.id, message);
  }
});

net.onAudio(({ id, audio }) => {
  const say = pendingAudio.get(id);
  if (!say) return;
  pendingAudio.delete(id);
  const receivedAt = Date.now();
  const tReceived = net.toServerTime(receivedAt);
  queue.push({ audio, say, tReceived, receiverClockOffset: tReceived - receivedAt });
});
