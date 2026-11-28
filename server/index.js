import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  LANGUAGES, MAX_UTTERANCE_CHARS, PARTIAL_INTERVAL_MS, ROOM_PATTERN, SIM_RATES, WS_PATH,
  encodeAudioFrame, parseMessage, validId,
} from '../shared/protocol.js';
import { createRooms } from './rooms.js';
import { createDownlink } from './throttle.js';
import { createScribeSessions, createSharedScribeSessions, createTokenMinter } from './tokens.js';
import { createTranslator } from './translate.js';
import { createSynthesizer } from './tts.js';
import { readIdentities } from './identities.js';
import { createRedisBridge } from './redis-bridge.js';
import { createMeeting, createMeetingExtractor } from './meeting.js';

const DEFAULT_PRESENTER_URL = 'https://cdn.perxona.ai/asia/prod/connect/latest/widget/entry/presenter.js';
const MAX_ACTIVE_JOBS = 2;
const MAX_WAITING_JOBS = 32;
const MAX_UTTERANCES_PER_SPEAKER = 4;
const PARTIAL_EXPIRY_MS = 1800;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const HOSTED_ROUTE = '/api/relay';
const RELAY_HTTP_ROUTES = new Set(['/api/config', '/api/connect-key', '/api/scribe-token', '/api/relay-health']);

function allowedRequest(req, env) {
  const host = req.headers.host;
  if (!host) return false;
  try {
    const origin = req.headers.origin;
    const explicit = env.APP_ORIGIN ? new URL(env.APP_ORIGIN) : null;
    const knownVercelHost = env.VERCEL === '1' &&
      [env.VERCEL_URL, env.VERCEL_PROJECT_PRODUCTION_URL, env.VERCEL_BRANCH_URL].includes(host);
    const expected = explicit?.host === host ? explicit
      : new URL(`${knownVercelHost || req.socket.encrypted ? 'https' : 'http'}://${host}`);
    return (explicit?.host === host || knownVercelHost || (!explicit && LOOPBACK.has(expected.hostname))) &&
      (!origin || origin === expected.origin) && req.headers['sec-fetch-site'] !== 'cross-site';
  } catch {
    return false;
  }
}

function isLanguage(value) {
  return typeof value === 'string' && Object.hasOwn(LANGUAGES, value);
}

function shortString(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

export function createRelay({
  env = process.env,
  logger = console,
  translate = createTranslator(env, logger),
  synthesize = createSynthesizer(env),
  mintToken = createTokenMinter(env),
  extractMeeting = createMeetingExtractor(env),
} = {}) {
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
  const rooms = createRooms();
  const bridge = env.REDIS_URL ? createRedisBridge(env.REDIS_URL, logger) : null;
  const sharedRequired = env.VERCEL === '1';
  const scribe = bridge
    ? createSharedScribeSessions(() => bridge.store(), mintToken, logger)
    : createScribeSessions(mintToken, logger);
  const jobs = [];
  let activeJobs = 0;

  const identities = readIdentities(env);
  const vad = Number(env.SCRIBE_VAD_SECONDS || 0.45);
  const config = {
    identities: identities.map(({ id, name, avatarId }) => ({ id, name, avatarId })),
    presenterUrl: env.PRESENTER_URL || DEFAULT_PRESENTER_URL,
    avatarId: env.PERXONA_AVATAR_ID || '',
    sceneId: env.PERXONA_SCENE_ID || '',
    voiceId: env.PERXONA_VOICE_ID || '',
    nodMotionId: env.PERXONA_NOD_MOTION_ID || '',
    scribeVadSeconds: Number.isFinite(vad) && vad >= 0.192 && vad <= 3 ? vad : 0.45,
  };

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (allowedRequest(req, env)) next();
    else res.status(403).json({ error: 'Use the relay’s own origin.' });
  });
  app.use((req, _res, next) => {
    const url = new URL(req.url, 'http://localhost');
    const route = url.searchParams.get('relayRoute');
    if (url.pathname === HOSTED_ROUTE && RELAY_HTTP_ROUTES.has(route)) req.url = route;
    next();
  });
  app.get('/api/relay-health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (sharedRequired && !bridge) return res.status(503).json({ error: 'This deployment needs REDIS_URL for call rooms.' });
    try {
      if (bridge) await (await bridge.store()).ping();
      return res.json({ ready: true });
    } catch {
      return res.status(503).json({ error: 'The call relay cannot reach shared Redis.' });
    }
  });
  app.get('/api/config', (_req, res) => res.json(config));
  // The Perxona Express sample hands the browser only its publishable Connect key.
  app.get('/api/connect-key', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const publishableKey = env.PERXONA_CONNECT_PUBLISHABLE_KEY;
    if (!publishableKey || publishableKey === env.PERXONA_CONNECT_SECRET_KEY) {
      res.status(503).json({ error: 'Set a distinct PERXONA_CONNECT_PUBLISHABLE_KEY on the relay.' });
      return;
    }
    res.json({ connect_key: publishableKey });
  });
  app.get('/api/scribe-token', scribe.respond);
  app.use('/probes', express.static(fileURLToPath(new URL('../scripts/out/', import.meta.url))));
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if ((pathname !== WS_PATH && pathname !== HOSTED_ROUTE) || !allowedRequest(req, env)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (sharedRequired && !bridge) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  function send(client, message, current) {
    return client.link.send(JSON.stringify(message), current);
  }

  function sendError(client, code, message, fields) {
    client.link.sendUrgent(JSON.stringify({ t: 'error', code, message, ...fields }));
  }

  function describePeer(client, state) {
    return { t: 'peer', state, name: client.name, identityName: client.identity?.name, avatarId: client.avatarId, pairId: client.call?.id };
  }

  async function join(client, message) {
    if (client.room || client.joining) {
      sendError(client, 'already_joined', 'This connection already joined a room.');
      return;
    }
    const room = typeof message.room === 'string' ? message.room.trim().toLowerCase() : '';
    const name = shortString(message.name, 48);
    const { lang, listenLang } = message;
    if (!ROOM_PATTERN.test(room) || !name || !isLanguage(lang) || !isLanguage(listenLang)) {
      sendError(client, 'invalid_join', 'Choose a valid room, name and languages.');
      return;
    }
    const identity = message.identityId ? identities.find(({ id }) => id === message.identityId) : identities[0];
    if (!identity) {
      sendError(client, 'invalid_identity', 'Choose a voice and avatar preset.');
      return;
    }
    client.joining = true;
    let scribeSession;
    try {
      if (message.capture !== false) scribeSession = await scribe.open(client);
    } catch {
      sendError(client, 'relay_unavailable', 'The relay could not start the microphone session.');
      return;
    } finally {
      client.joining = false;
    }
    if (!client.closed && rooms.join(client, room)) {
      client.scribeSession = scribeSession;
    } else {
      void closeScribe(scribeSession);
      if (!client.closed) sendError(client, 'room_full', 'This room already has two callers.');
      return;
    }
    Object.assign(client, { name, lang, listenLang, identity, avatarId: identity?.avatarId || config.avatarId });
    send(client, { t: 'joined', scribeSession: client.scribeSession });
    if (client.peer) {
      const call = client.call;
      const members = [client, client.peer];
      Object.assign(call, { captions: new Map(), pendingCaptions: [], sequence: 0, audioEpoch: 0, contextTurns: [] });
      call.meeting = createMeeting(extractMeeting, call.lifetime.signal, () => {
        for (const member of members) {
          send(member, { t: 'meeting', pairId: call.id, ...call.meeting.snapshot(member) }, () => !call.lifetime.signal.aborted);
        }
      }, logger);
      send(client, describePeer(client.peer, 'joined'));
      send(client.peer, describePeer(client, 'joined'));
    }
  }

  function setSpeaking(client, on) {
    if (client.speaking === on) return;
    client.speaking = on;
    if (client.peer) {
      const { signal } = client.call.lifetime;
      send(client.peer, { t: 'speaking', on }, () => !signal.aborted);
    }
  }

  function stopSpeaking(client) {
    clearTimeout(client.partialTimer);
    setSpeaking(client, false);
  }

  function partial(client, message) {
    const now = Date.now();
    if (!client.call || message.pairId !== client.call.id || now - client.lastPartial < PARTIAL_INTERVAL_MS) return;
    client.lastPartial = now;
    setSpeaking(client, true);
    clearTimeout(client.partialTimer);
    client.partialTimer = setTimeout(() => stopSpeaking(client), PARTIAL_EXPIRY_MS);
  }

  function audible(job) {
    return !job.signal.aborted && job.epoch === job.call.audioEpoch;
  }

  function lineAudio(job, status) {
    send(job.peer, { t: 'lineAudio', pairId: job.call.id, lineId: job.lineId, status }, () => !job.signal.aborted);
  }

  function flushCaptions(call) {
    while (call.pendingCaptions[0]?.caption) {
      const job = call.pendingCaptions.shift();
      call.captions.set(job.lineId, { line: job.caption, job });
      if (call.captions.size > 24) call.captions.delete(call.captions.keys().next().value);
      for (const member of [job.client, job.peer]) {
        member.link.sendCaption(JSON.stringify({ ...job.caption, own: member === job.client }), () => !job.signal.aborted);
      }
      if (!audible(job)) lineAudio(job, 'skipped');
      job.releaseCaption();
    }
  }

  function flushResults(client) {
    while (client.utterances[0]?.done) {
      const job = client.utterances.shift();
      if (!audible(job)) continue;
      const { peer, message, audio } = job;
      if (job.failed) {
        lineAudio(job, 'unavailable');
        sendError(peer, 'speech_unavailable', 'The incoming speech could not be synthesized.', { id: job.id, direction: 'receive' });
        continue;
      }
      message.lat.tSend = Date.now();
      if (!peer.link.sendSpeech(JSON.stringify(message), audio, () => audible(job))) {
        lineAudio(job, 'skipped');
        sendError(peer, 'downlink_busy', 'An incoming utterance was skipped because the link was busy.', { id: job.id, direction: 'receive' });
      }
    }
  }

  async function runJob(job) {
    const { client, peer, id, text, signal, lat, call, lineId } = job;
    let result;
    try {
      result = await translate({ text, sourceLang: client.lang, targetLang: peer.listenLang, signal, clarification: job.clarification });
    } catch {
      result = { text, lang: client.lang, emo: 'neutral', fallback: client.lang !== peer.listenLang };
    }
    if (signal.aborted) return;
    lat.tLlm = Date.now();
    job.caption = { t: 'caption', id, lineId, pairId: call.id, speaker: client.name, src: text, srcLang: client.lang,
      text: result.text, lang: result.lang, fallback: result.fallback };
    flushCaptions(call);
    const release = () => job.releaseCaption();
    signal.addEventListener('abort', release, { once: true });
    try {
      await job.captionReady;
      if (!audible(job)) return;
      const audioSignal = AbortSignal.any([signal, job.audioController.signal]);
      const speech = await synthesize({ text: result.text, lang: result.lang, signal: audioSignal, voiceId: client.identity?.voiceId });
      if (!audible(job)) return;
      lat.tTts = Date.now();
      job.audio = encodeAudioFrame(id, speech.mp3Buffer);
      job.message = { ...job.caption, t: 'say', emo: result.emo, dur: speech.durMs, align: speech.align, lat };
    } catch (error) {
      if (audible(job)) logger.warn(`Utterance ${id} failed: ${error.message}`);
      job.failed = true;
    } finally {
      signal.removeEventListener('abort', release);
      job.done = true;
      if (!signal.aborted) flushResults(client);
    }
  }

  function clarify(client, message) {
    const call = client.call;
    const entry = call?.captions.get(message.lineId);
    if (!entry || message.pairId !== call.id) return;
    call.audioEpoch++;
    call.flagged = entry.line;
    call.contextTurns.length = 0;
    for (const member of [client, client.peer]) {
      for (const job of member.utterances) job.audioController.abort();
      // Discard old bursts before publishing the new clarification.
      member.link.discardStale();
      send(member, { t: 'clarification', pairId: call.id, lineId: entry.line.lineId, src: entry.line.src, text: entry.line.text, by: client.name });
    }
  }

  function runWaitingJobs() {
    while (activeJobs < MAX_ACTIVE_JOBS && jobs.length) {
      const job = jobs.shift();
      if (job.signal.aborted) continue;
      activeJobs++;
      void runJob(job).finally(() => {
        activeJobs--;
        runWaitingJobs();
      });
    }
  }

  function utterance(client, message) {
    if (!client.call || message.pairId !== client.call.id) return;
    const tRecv = Date.now();
    stopSpeaking(client);
    const { id, tEnd, tCommit, estimated } = message;
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!validId(id) || id <= client.lastId || !text || text.length > MAX_UTTERANCE_CHARS || !Number.isFinite(tEnd)) {
      sendError(client, 'invalid_utterance', 'Send a new utterance ID, text and speech end time.');
      return;
    }
    if (client.utterances.length >= MAX_UTTERANCES_PER_SPEAKER || jobs.length >= MAX_WAITING_JOBS) {
      sendError(client, 'relay_busy', 'The relay is still processing speech. Try again in a moment.', { id });
      return;
    }
    client.lastId = id;
    const lat = { tEnd, ...(Number.isFinite(tCommit) && { tCommit }), tRecv, ...(estimated === true && { estimated }) };
    const call = client.call;
    const caption = Promise.withResolvers();
    const turn = { text, lang: client.lang };
    const clarification = call.flagged && {
      flagged: { src: call.flagged.src, text: call.flagged.text },
      dialogue: call.contextTurns.slice(),
    };
    if (call.flagged) {
      call.contextTurns.push(turn);
      if (call.contextTurns.length > 6) call.contextTurns.shift();
    }
    const job = { client, peer: client.peer, call, id, text, lat, lineId: String(++call.sequence), epoch: call.audioEpoch,
      signal: call.lifetime.signal, audioController: new AbortController(), clarification,
      captionReady: caption.promise, releaseCaption: caption.resolve };
    call.pendingCaptions.push(job);
    call.meeting.accept(turn);
    client.utterances.push(job);
    jobs.push(job);
    runWaitingJobs();
  }

  function receive(client, raw, binary) {
    const message = binary ? null : parseMessage(raw.toString());
    switch (message?.t) {
      case 'ping':
        if (Number.isFinite(message.ts)) {
          client.link.sendUrgent(JSON.stringify({ t: 'pong', ts: message.ts, now: Date.now() }));
        }
        break;
      case 'join':
        void join(client, message);
        break;
      case 'sim':
        if (SIM_RATES.includes(message.kbps)) client.link.setRate(message.kbps);
        else sendError(client, 'invalid_sim', 'Choose a supported link speed.');
        break;
      case 'partial':
        partial(client, message);
        break;
      case 'clarify':
        clarify(client, message);
        break;
      case 'confirm':
        if (client.call?.id === message.pairId) client.call?.meeting.confirm(client, message.revision);
        break;
      case 'utt':
        utterance(client, message);
        break;
      default:
        sendError(client, 'invalid_message', 'Unsupported relay message.');
    }
  }

  async function closeScribe(capability) {
    try { await scribe.close(capability); } catch { logger.warn('Could not revoke Scribe session.'); }
  }

  function attachSession(socket, req) {
    const client = {
      origin: req.headers.origin, link: createDownlink(socket), lastId: 0, lastPartial: -Infinity,
      utterances: [], speaking: false,
    };
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => receive(client, raw, binary));
    socket.once('close', () => {
      client.link.close();
      client.closed = true;
      void closeScribe(client.scribeSession);
      clearTimeout(client.partialTimer);
      const departed = describePeer(client, 'left');
      const peer = rooms.leave(client);
      if (!peer) return;
      stopSpeaking(peer);
      peer.link.discardStale();
      send(peer, departed);
      for (let i = jobs.length - 1; i >= 0; i--) {
        if (jobs[i].signal.aborted) jobs.splice(i, 1);
      }
    });
  }

  bridge?.attach(attachSession);
  wss.on('connection', bridge ? bridge.accept : attachSession);

  async function close() {
    for (const socket of wss.clients) socket.terminate();
    await Promise.all([
      new Promise((resolve) => wss.close(resolve)),
      new Promise((resolve) => server.close(resolve)),
      bridge?.close(),
    ]);
  }

  return { app, server, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8083);
  const host = process.env.HOST || '127.0.0.1';
  const relay = createRelay();
  relay.server.listen(port, host, () => console.log(`Perxona relay listening at http://${host}:${port}`));
}
