import { randomBytes } from 'node:crypto';
import { elevenPost } from './eleven.js';

export function createTokenMinter(env = process.env) {
  return async function mintToken(signal) {
    const payload = await elevenPost('/v1/single-use-token/realtime_scribe', {
      key: env.ELEVENLABS_API_KEY,
      signal,
    });
    if (typeof payload.token !== 'string' || !payload.token) throw new Error('ElevenLabs returned no token.');
    return payload.token;
  };
}

export function createScribeSessions(mintToken, logger) {
  const sessions = new Map();
  let inFlight = 0;

  return {
    open(client) {
      const capability = randomBytes(24).toString('base64url');
      sessions.set(capability, { client, controller: new AbortController(), lastRequest: -Infinity });
      return capability;
    },

    close(capability) {
      sessions.get(capability)?.controller.abort();
      sessions.delete(capability);
    },

    async respond(req, res) {
      res.set('Cache-Control', 'no-store');
      const capability = /^Bearer (\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
      const session = sessions.get(capability);
      if (!session || (req.get('origin') && req.get('origin') !== session.client.origin)) {
        res.status(401).json({ error: 'Join the relay with microphone capture enabled first.' });
        return;
      }

      const now = Date.now();
      if (now - session.lastRequest < 1000 || session.minting || inFlight >= 4) {
        res.set('Retry-After', '1').status(429).json({ error: 'Please retry the Scribe token request in a moment.' });
        return;
      }

      session.lastRequest = now;
      session.minting = true;
      inFlight++;
      try {
        const token = await mintToken(session.controller.signal);
        if (session.controller.signal.aborted) {
          res.status(401).json({ error: 'The relay session ended.' });
          return;
        }
        res.json({ token });
      } catch (error) {
        if (!session.controller.signal.aborted) logger.warn(`Scribe token request failed: ${error.message}`);
        res.status(502).json({ error: 'Scribe could not issue a token. Check the relay configuration.' });
      } finally {
        session.minting = false;
        inFlight--;
      }
    },
  };
}

export function createSharedScribeSessions(store, mintToken, logger) {
  const name = (capability) => 'perxona:scribe:v1:' + capability;
  return {
    async open(client) {
      const capability = randomBytes(24).toString('base64url');
      const redis = await store();
      await redis.set(name(capability), client.origin || '', 'EX', 900);
      return capability;
    },
    async close(capability) {
      if (!capability) return;
      const redis = await store();
      await redis.del(name(capability), name(capability) + ':mint');
    },
    async respond(req, res) {
      res.set('Cache-Control', 'no-store');
      const capability = /^Bearer ([A-Za-z0-9_-]{32})$/i.exec(req.get('authorization') ?? '')?.[1];
      const invalid = () => res.status(401).json({ error: 'Join the relay with microphone capture enabled first.' });
      if (!capability) return invalid();
      try {
        const redis = await store();
        const key = name(capability);
        const origin = await redis.get(key);
        if (origin === null || (req.get('origin') && req.get('origin') !== origin)) return invalid();
        if (!await redis.set(key + ':mint', '1', 'PX', 8000, 'NX')) {
          return res.set('Retry-After', '1').status(429).json({ error: 'Please retry the Scribe token request in a moment.' });
        }
        try {
          const token = await mintToken(AbortSignal.timeout(5000));
          if (await redis.get(key) === null) return invalid();
          return res.json({ token });
        } finally {
          await redis.pexpire(key + ':mint', 1000);
        }
      } catch (error) {
        logger.warn('Shared Scribe token request failed:', error.status ?? error.code ?? error.name);
        if (!res.headersSent) return res.status(502).json({ error: 'Scribe could not issue a token. Check the relay configuration.' });
      }
    },
  };
}
