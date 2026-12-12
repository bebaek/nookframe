import { execFile } from 'node:child_process';
import { open, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { MailError } from './store.js';

const exec = promisify(execFile);
const maxBytes = 10 * 1024 * 1024;

// Use the same indexed copy for metadata and bytes. Call under the account
// sync lock so a concurrent index update cannot reorder label duplicates.
export async function attachments(config: string, message: string, output?: { part: string; path: string }) {
  if (!/^[a-zA-Z0-9._+%=-]+@[a-zA-Z0-9.-]+$/.test(message) || message.length > 900) throw new MailError('INVALID_MESSAGE_ID');
  const show = (format: string, part: number, limit: number) => exec('/usr/bin/notmuch', [`--config=${config}`, 'show', `--format=${format}`, '--decrypt=false', '--verify=false', '--duplicate=1', `--part=${part}`, '--', `id:"${message}"`], { encoding: 'buffer', maxBuffer: limit, timeout: 30000, killSignal: 'SIGKILL' });
  let record;
  try { record = JSON.parse((await show('json', 0, 4 * 1024 * 1024)).stdout.toString()); }
  catch { throw new MailError('MESSAGE_UNAVAILABLE_OR_TOO_LARGE'); }
  if (record?.id !== message || !Array.isArray(record.body)) throw new MailError('MESSAGE_ID_MISMATCH');
  const parts: { id: number; name: string; type: string }[] = [];
  function visit(nodes: any[], depth: number) {
    if (depth > 40) throw new MailError('MESSAGE_TOO_COMPLEX');
    for (const p of nodes) {
      const type = String(p['content-type'] ?? '').toLowerCase();
      if (type === 'multipart/encrypted') continue;
      if (type.startsWith('multipart/') && Array.isArray(p.content)) visit(p.content, depth + 1);
      else if (Number.isSafeInteger(p.id) && p.id > 0 && (p.filename || p['content-disposition'] === 'attachment')) parts.push({ id: p.id, name: String(p.filename ?? '').slice(0, 200), type: type.slice(0, 100) });
    }
  }
  visit(record.body, 0);
  if (!output) return { untrustedEmail: true, message, attachments: parts };
  const selected = parts.find(p => String(p.id) === output.part);
  if (!selected) throw new MailError('ATTACHMENT_NOT_FOUND');
  let data: Buffer;
  try { data = (await show('raw', selected.id, maxBytes)).stdout; }
  catch { throw new MailError('ATTACHMENT_UNAVAILABLE_OR_TOO_LARGE'); }
  // Never derive a path from MIME metadata or replace an existing entry.
  const file = await open(output.path, 'wx', 0o600);
  try { try { await file.writeFile(data); } finally { await file.close(); } }
  catch (error) { await unlink(output.path); throw error; }
  return { message, part: selected.id, bytes: data.length, path: output.path };
}
