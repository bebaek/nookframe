import { readFile } from 'node:fs/promises';
import { uuid } from './command-store.js';
import { commandJobsPath } from './command-http.js';

const retentionUsage = 'Retention: nookframe jobs commands retention [preview --file FILE | set --revision N --file FILE]';
const usage = 'Usage: nookframe jobs commands list | create --file FILE | show ID | edit ID --revision N --file FILE | pause ID --revision N | resume ID --revision N | delete ID --revision N | run ID --revision N --request-id UUID | runs [ID] | run-show ID | output ID | acknowledge ID --verified-processes-exited';
export async function commandCli(args: string[], readInput: (file: string) => Promise<unknown>) {
  const [action, id, revFlag, rev, option, value] = args;
  if (action === 'help' || !action) { console.log(`${usage}\n${retentionUsage}`); return; }
  const isId = !!id && uuid.test(id);
  const checkedRevision = isId && revFlag === '--revision' && /^[1-9]\d*$/.test(rev ?? '');
  let path = '', method = 'GET', input: unknown;
  if (action === 'list' && args.length === 1) { /* Collection endpoint. */ }
  else if (action === 'retention') {
    path = '/retention';
    if (args.length === 1) { /* Read current policy. */ }
    else if (args.length === 4 && id === 'preview' && revFlag === '--file') {
      method = 'POST'; path += '/preview'; input = { policy: await readInput(rev) };
    } else if (args.length === 6 && id === 'set' && revFlag === '--revision' && /^\d+$/.test(rev) && option === '--file') {
      method = 'PATCH'; input = { revision: Number(rev), policy: await readInput(value) };
    } else throw new Error(retentionUsage);
  }
  else if (action === 'show' && isId && args.length === 2) path = `/${id}`;
  else if (action === 'runs' && (args.length === 1 || (isId && args.length === 2))) path = id ? `/${id}/runs` : '/runs';
  else if ((action === 'run-show' || action === 'output') && isId && args.length === 2) path = `/runs/${id}${action === 'output' ? '/output' : ''}`;
  else if (action === 'create' && id === '--file' && args.length === 3) { method = 'POST'; input = await readInput(revFlag); }
  else if ((action === 'pause' || action === 'resume') && checkedRevision && args.length === 4) {
    method = 'PATCH'; path = `/${id}`; input = { revision: Number(rev), enabled: action === 'resume' };
  } else if (action === 'delete' && checkedRevision && args.length === 4) {
    method = 'DELETE'; path = `/${id}`; input = { revision: Number(rev) };
  } else if (action === 'edit' && checkedRevision && option === '--file' && args.length === 6) {
    method = 'PATCH'; path = `/${id}`; input = { revision: Number(rev), enabled: false, definition: await readInput(value) };
  } else if (action === 'run' && checkedRevision && option === '--request-id' && args.length === 6 && uuid.test(value)) {
    method = 'POST'; path = `/${id}/run`; input = { revision: Number(rev), requestId: value };
  } else if (action === 'acknowledge' && isId && revFlag === '--verified-processes-exited' && args.length === 3) {
    method = 'POST'; path = `/runs/${id}/acknowledge`; input = { verifiedProcessesExited: true };
  } else throw new Error(usage);
  return ownerRequest(commandJobsPath + path, method, input, action === 'output');
}

export async function ownerRequest(path: string, method: string, input?: unknown, binary = false) {
  const base = new URL(process.env.NOOKFRAME_COMMAND_JOBS_ORIGIN || process.env.PUBLIC_ORIGIN || `http://127.0.0.1:${process.env.PORT || 3000}`);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('Use an HTTPS owner origin or a loopback HTTP origin');
  const tokenFile = process.env.NOOKFRAME_COMMAND_JOBS_TOKEN_FILE || process.env.ACCESS_TOKEN_FILE;
  const token = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : '';
  if (!loopback && !token) throw new Error('Set NOOKFRAME_COMMAND_JOBS_TOKEN_FILE for the owner');
  const response = await fetch(new URL(path, base), {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(input !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!response.ok) {
    const message = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(message?.error || `Owner API returned HTTP ${response.status}`);
  }
  if (binary) process.stdout.write(Buffer.from(await response.arrayBuffer()));
  else console.log(JSON.stringify(await response.json(), null, 2));
}
