import { threadTitle } from '../thread-title.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { JobStore, ExternalCapacity, ExternalConflict } from './store.js';

export const agentRunsPath = '/api/agent-runs';
const digest = (s: string) => createHash('sha256').update(s).digest();

// Dedicated machine credential only; never accept browser cookies or admin tokens.
export function externalRuns(store: JobStore, secret: string, draining: () => boolean) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(secret)) throw new Error('Expected a dedicated base64url agent-runs token (at least 32 random bytes)');
  const expected = digest(secret);
  return runHandler(store, draining, req => {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(req.headers.authorization ?? '');
    return !!bearer && timingSafeEqual(expected, digest(bearer[1]));
  });
}

// Call only while holding the exclusive runner lease for this store. The
// private directory protects the socket even between listen() and chmod().
export async function listenSelfRuns(store: JobStore, draining: () => boolean) {
  const dir = join(store.directory, 'self');
  await mkdir(dir, { mode: 0o700, recursive: true });
  const owner = process.getuid!();
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== owner || (info.mode & 0o077)) throw new Error('Agent-run socket directory must be private and owner-only');
  const path = join(dir, 'runs.sock');
  if (Buffer.byteLength(path) > 103) throw new Error('Agent-run socket path too long; shorten NOOKFRAME_JOBS_DIR');
  const old = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (old) {
    if (!old.isSocket() || old.uid !== owner) throw new Error('Unexpected agent-run socket path');
    await unlink(path);
  }
  const server = createServer(runHandler(store, draining, () => true, true));
  server.listen(path); await once(server, 'listening');
  await chmod(path, 0o600);
  return () => new Promise<void>((resolve, reject) => { server.close(err => err ? reject(err) : resolve()); server.closeAllConnections(); });
}

function runHandler(store: JobStore, draining: () => boolean, authorized: (req: IncomingMessage) => boolean, chatAccess = false) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, data?: unknown) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
    if (req.headers.origin !== undefined || req.headers.cookie !== undefined) return send(403);
    if (!authorized(req)) return send(401);
    try {
      let run;
      if (req.method === 'POST' && req.url === agentRunsPath) {
        if (draining()) return send(503);
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return send(415);
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[A-Za-z0-9:._-]{1,160}$/.test(key)) return send(400);
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 65536) return send(413); chunks.push(chunk); }
        let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400); }
        if (!body || typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 20000 || (body.notify !== undefined && body.notify !== 'on_completion') || Object.keys(body).some(k => !['prompt', 'notify', 'title'].includes(k))) return send(400);
        let title: string | undefined;
        try { if (body.title !== undefined) title = threadTitle(body.title); } catch { return send(400); }
        run = (await store.submitExternal(key, body.prompt, chatAccess, title)).run;
      } else {
        const match = /^\/api\/agent-runs\/([a-f0-9-]{36})$/.exec(req.url ?? '');
        if (!match || req.method !== 'GET') return send(404);
        run = (await store.runs()).find(r => r.id === match[1] && r.externalKey && (chatAccess || !r.chatAccess));
        if (!run) return send(404);
      }
      return send(req.method === 'POST' ? 202 : 200, { run_id: run.id, status: run.status, thread_url: run.threadId ? `/#thread=${encodeURIComponent(run.threadId)}` : null });
    } catch (err) {
      return send(err instanceof ExternalConflict ? 409 : err instanceof ExternalCapacity ? 429 : 500);
    }
  };
}
