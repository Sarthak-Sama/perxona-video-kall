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
