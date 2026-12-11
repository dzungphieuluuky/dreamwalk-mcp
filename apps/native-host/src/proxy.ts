import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function authenticatedProxy(token: string, exchange: (message: unknown) => Promise<unknown>) {
  if (token.length < 32) throw new Error('Pair with the installation token before starting the proxy');
  const expected = Buffer.from('Bearer ' + token);
  return createServer(async (req, res) => {
    const credential = Buffer.from(req.headers.authorization || '');
    if (credential.length !== expected.length || !timingSafeEqual(credential, expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(404).end(); return; }
    const buffers: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { res.writeHead(413).end(); return; }
        buffers.push(chunk);
      }
      const reply = await exchange(JSON.parse(Buffer.concat(buffers).toString('utf8')));
      if (reply === undefined) res.writeHead(202).end();
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    } catch (error) { res.writeHead(error instanceof SyntaxError ? 400 : 502).end(); }
  });
}
