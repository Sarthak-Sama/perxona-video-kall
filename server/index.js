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
import { createScribeSessions, createTokenMinter } from './tokens.js';
import { createTranslator } from './translate.js';
import { createSynthesizer } from './tts.js';

const DEFAULT_PRESENTER_URL = 'https://cdn.perxona.ai/asia/prod/connect/latest/widget/entry/presenter.js';
const MAX_ACTIVE_JOBS = 2;
const MAX_WAITING_JOBS = 32;
const MAX_UTTERANCES_PER_SPEAKER = 4;
const PARTIAL_EXPIRY_MS = 1800;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function allowedRequest(req, appOrigin) {
  const host = req.headers.host;
  if (!host) return false;
  try {
    const origin = req.headers.origin;
    const expected = appOrigin
      ? new URL(appOrigin)
      : new URL(`${req.socket.encrypted ? 'https' : 'http'}://${host}`);
    return (appOrigin ? expected.host === host : LOOPBACK.has(expected.hostname)) &&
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
} = {}) {
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
  const rooms = createRooms();
  const scribe = createScribeSessions(mintToken, logger);
  const jobs = [];
  let activeJobs = 0;

  const vad = Number(env.SCRIBE_VAD_SECONDS || 0.45);
  const config = {
    presenterUrl: env.PRESENTER_URL || DEFAULT_PRESENTER_URL,
    avatarId: env.PERXONA_AVATAR_ID || '',
    sceneId: env.PERXONA_SCENE_ID || '',
    voiceId: env.PERXONA_VOICE_ID || '',
    nodMotionId: env.PERXONA_NOD_MOTION_ID || '',
    scribeVadSeconds: Number.isFinite(vad) && vad >= 0.192 && vad <= 3 ? vad : 0.45,
  };

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (allowedRequest(req, env.APP_ORIGIN)) next();
    else res.status(403).json({ error: 'Use the relay’s own origin.' });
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
    if (req.url !== WS_PATH || !allowedRequest(req, env.APP_ORIGIN)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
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
    return { t: 'peer', state, name: client.name, avatarId: client.avatarId, pairId: client.call?.id };
  }

  function join(client, message) {
    if (client.room) {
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
    if (!rooms.join(client, room)) {
      sendError(client, 'room_full', 'This room already has two callers.');
      return;
    }
    Object.assign(client, { name, lang, listenLang, avatarId: shortString(message.avatarId, 128) || config.avatarId });
    if (message.capture !== false) client.scribeSession = scribe.open(client);
    send(client, { t: 'joined', scribeSession: client.scribeSession });
    if (client.peer) {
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

  function flushResults(client) {
    while (client.utterances[0]?.done) {
      const job = client.utterances.shift();
      if (job.signal.aborted) continue;
      const { peer, message, audio } = job;
      if (job.failed) {
        sendError(client, 'speech_unavailable', 'Speech synthesis failed. Try another sentence.', { id: job.id, direction: 'send' });
        sendError(peer, 'speech_unavailable', 'The incoming speech could not be synthesized.', { id: job.id, direction: 'receive' });
        continue;
      }
      message.lat.tSend = Date.now();
      if (!peer.link.sendSpeech(JSON.stringify(message), audio, () => !job.signal.aborted)) {
        sendError(client, 'downlink_busy', 'The listener’s link could not keep up.', { id: job.id, direction: 'send' });
        sendError(peer, 'downlink_busy', 'An incoming utterance was skipped because the link was busy.', { id: job.id, direction: 'receive' });
      }
    }
  }

  async function runJob(job) {
    const { client, peer, id, text, signal, lat } = job;
    try {
      const result = await translate({ text, sourceLang: client.lang, targetLang: peer.listenLang, signal });
      if (signal.aborted) return;
      lat.tLlm = Date.now();
      const speech = await synthesize({ text: result.text, lang: result.lang, signal });
      if (signal.aborted) return;
      lat.tTts = Date.now();
      job.audio = encodeAudioFrame(id, speech.mp3Buffer);
      job.message = {
        t: 'say', id, src: text, text: result.text, emo: result.emo, dur: speech.durMs,
        align: speech.align, lang: result.lang, fallback: result.fallback, lat,
      };
    } catch (error) {
      if (!signal.aborted) logger.warn(`Utterance ${id} failed: ${error.message}`);
      job.failed = true;
    } finally {
      job.done = true;
      if (!signal.aborted) flushResults(client);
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
    const job = { client, peer: client.peer, id, text, lat, signal: client.call.lifetime.signal };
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
        join(client, message);
        break;
      case 'sim':
        if (SIM_RATES.includes(message.kbps)) client.link.setRate(message.kbps);
        else sendError(client, 'invalid_sim', 'Choose a supported link speed.');
        break;
      case 'partial':
        partial(client, message);
        break;
      case 'utt':
        utterance(client, message);
        break;
      default:
        sendError(client, 'invalid_message', 'Unsupported relay message.');
    }
  }

  wss.on('connection', (socket, req) => {
    const client = {
      origin: req.headers.origin, link: createDownlink(socket), lastId: 0, lastPartial: -Infinity,
      utterances: [], speaking: false,
    };
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => receive(client, raw, binary));
    socket.once('close', () => {
      client.link.close();
      scribe.close(client.scribeSession);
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
  });

  async function close() {
    for (const socket of wss.clients) socket.terminate();
    await Promise.all([
      new Promise((resolve) => wss.close(resolve)),
      new Promise((resolve) => server.close(resolve)),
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
