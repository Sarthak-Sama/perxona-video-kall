import { Agent, request } from 'node:https';

const agent = new Agent({ keepAlive: true, maxSockets: 8 });
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export function elevenPost(path, { key, body, signal, timeoutMs = 5000 }) {
  if (!key) return Promise.reject(new Error('ELEVENLABS_API_KEY is missing.'));
  const json = body ? JSON.stringify(body) : null;
  const deadline = AbortSignal.timeout(timeoutMs);

  return new Promise((resolve, reject) => {
    const req = request(new URL(path, 'https://api.elevenlabs.io'), {
      method: 'POST',
      agent,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: {
        'xi-api-key': key,
        accept: 'application/json',
        ...(json && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) }),
      },
    }, (res) => {
      res.on('error', reject);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`ElevenLabs returned HTTP ${res.statusCode}.`));
        return;
      }

      let total = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('ElevenLabs response is too large.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on('error', reject);
    req.end(json ?? undefined);
  });
}
