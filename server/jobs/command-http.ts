import type { IncomingMessage, ServerResponse } from 'node:http';
import { CommandJobError, type CommandStore, fields, uuid } from './command-store.js';

export const commandJobsPath = '/api/jobs/commands';
async function body(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new CommandJobError('Expected JSON', 415);
  let size = 0;
  const chunks: Buffer[] = [];
  // Consume oversize requests without buffering more or destroying the socket.
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 65536) chunks.push(chunk);
  }
  if (size > 65536) throw new CommandJobError('Request exceeds 64 KiB', 413);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new CommandJobError('Invalid JSON'); }
}
export async function commandHttp(req: IncomingMessage, res: ServerResponse, store: CommandStore, authenticated: () => boolean, draining: () => boolean) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  try {
    const path = (req.url ?? '').slice(commandJobsPath.length);
    const parts = path.split('/').slice(1);
    const [first, second, third] = parts;
    const isJob = !!first && uuid.test(first);
    const isRun = first === 'runs' && !!second && uuid.test(second);
    let result: unknown;
    if (req.method === 'GET') {
      if (path === '') result = store.list();
      else if (path === '/retention') result = store.retention();
      else if (isJob && parts.length === 1) result = store.get(first);
      else if (isJob && second === 'runs' && parts.length === 2) result = store.runs(first);
      else if (path === '/runs') result = store.runs();
      else if (isRun && parts.length === 2) result = store.getRun(second);
      else if (isRun && third === 'output' && parts.length === 3) {
        const output = store.output(second);
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(output); return;
      } else throw new CommandJobError('Not found', 404);
    } else if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
      const input = await body(req);
      if (!authenticated()) throw new CommandJobError('Authentication required', 401);
      if (draining()) throw new CommandJobError('Service draining', 503);
      if (req.method === 'POST' && path === '/retention/preview') result = store.previewRetention(input);
      else if (req.method === 'PATCH' && path === '/retention') result = store.setRetention(input);
      else if (req.method === 'POST' && path === '') { result = store.create(input); res.statusCode = 201; }
      else if (req.method === 'PATCH' && isJob && parts.length === 1) result = store.change(first, input);
      else if (req.method === 'DELETE' && isJob && parts.length === 1) result = store.remove(first, input);
      else if (req.method === 'POST' && isJob && second === 'run' && parts.length === 2) { result = store.manual(first, input); res.statusCode = 202; }
      else if (req.method === 'POST' && isRun && third === 'acknowledge' && parts.length === 3) {
        if (fields(input, ['verifiedProcessesExited']).verifiedProcessesExited !== true) throw new CommandJobError('Missing recovery confirmation');
        result = store.acknowledge(second);
      } else throw new CommandJobError('Unknown operation', 404);
    } else throw new CommandJobError('Method not allowed', 405);
    res.end(JSON.stringify(result));
  } catch (error) {
    res.writeHead(error instanceof CommandJobError ? error.status : 503).end(JSON.stringify({ error: error instanceof CommandJobError ? error.message : 'Command jobs unavailable' }));
  }
}
