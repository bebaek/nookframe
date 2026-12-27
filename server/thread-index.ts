import { closeSync, createReadStream, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { ThreadChoice } from '../shared/protocol.js';

// Reading the header must not allocate or decode the entire conversation.
export function sessionHeader(path: string) {
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.allocUnsafe(4096);
    const parts: Buffer[] = [];
    for (;;) {
      const n = readSync(fd, chunk);
      const end = chunk.subarray(0, n).indexOf(10);
      parts.push(Buffer.from(chunk.subarray(0, end < 0 ? n : end)));
      if (!n || end >= 0) break;
    }
    return JSON.parse(Buffer.concat(parts).toString()) as { type: string; id: string; cwd: string; timestamp: string };
  } finally { closeSync(fd); }
}

function fingerprint(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || realpathSync(path) !== path) throw new Error('Invalid thread');
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

// Mirror Pi's session listing: latest explicit name (including clears), first
// user text, and activity/search only from user and assistant messages.
async function summarize(path: string, header: ReturnType<typeof sessionHeader>) {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const messages: string[] = [];
  let name = '', first = '', last = 0;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type === 'session_info') name = entry.name?.trim() || '';
      if (entry?.type !== 'message') continue;
      const m = entry.message;
      if (m?.role !== 'user' && m?.role !== 'assistant') continue;
      const time = typeof m.timestamp === 'number' ? m.timestamp : Date.parse(entry.timestamp);
      if (Number.isFinite(time)) last = Math.max(last, time);
      const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content)
        ? m.content.filter((b: { type: string }) => b?.type === 'text').map((b: { text: string }) => b.text).join(' ') : '';
      if (!text) continue;
      messages.push(text);
      if (!first && m.role === 'user') first = text;
    }
  } finally { stream.destroy(); }
  const title = (name || first || 'New thread').replace(/\s+/g, ' ').slice(0, 100);
  const updatedAt = new Date(last || Date.parse(header.timestamp) || lstatSync(path).mtimeMs).toISOString();
  return { title, updatedAt, body: messages.join(' ').replace(/\s+/g, ' ') };
}

// Derived, private data. Paths always come from discovery, never from SQLite.
export class ThreadIndex {
  private db: DatabaseSync;
  constructor(file: string) {
    closeSync(openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, stamp TEXT, title TEXT, updatedAt TEXT, body TEXT, heading TEXT);
      CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(words, tokenize='trigram case_sensitive 1', detail=none, content='', contentless_delete=1);`);
  }
  private transaction(fn: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try { fn(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private write(sql: string) {
    // Even DELETE returns lastInsertRowid, which can be a 64-bit FTS shadow row ID.
    const statement = this.db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }
  private remove(id: string) {
    this.write('DELETE FROM terms WHERE rowid IN (SELECT rowid FROM threads WHERE id=?)').run(id);
    this.write('DELETE FROM threads WHERE id=?').run(id);
  }
  delete(id: string) { this.transaction(() => this.remove(id)); }
  async update(id: string, path: string, validate: () => ReturnType<typeof sessionHeader>, native: boolean) {
    let stamp = fingerprint(path);
    if (this.db.prepare('SELECT 1 FROM threads WHERE id=? AND stamp=?').get(id, stamp)) return;
    let header = validate();
    let summary = await summarize(path, header);
    // Retry a racing first write once. Never serve a previous file's text if
    // the path is being replaced or the writer is still appending.
    const after = fingerprint(path);
    if (after !== stamp) {
      stamp = after;
      header = validate();
      summary = await summarize(path, header);
      if (fingerprint(path) !== stamp) { this.delete(id); return; }
    }
    const { title, updatedAt, body } = summary;
    const heading = native ? `${header.cwd} — ${title}` : title;
    this.transaction(() => {
      this.remove(id);
      const row = this.write('INSERT INTO threads VALUES (?,?,?,?,?,?)').run(id, stamp, title, updatedAt, body, heading);
      this.write('INSERT INTO terms(rowid,words) VALUES (?,?)').run(row.lastInsertRowid, `${heading.toLowerCase()}\n${body.toLowerCase()}`.replaceAll('\0', ' '));
    });
  }
  current(id: string, path: string) {
    return !!this.db.prepare('SELECT 1 FROM threads WHERE id=? AND stamp=?').get(id, fingerprint(path));
  }
  ids() { return this.db.prepare('SELECT id FROM threads').all().map(row => String(row.id)); }
  list(query = '', id?: string): (ThreadChoice & { excerpt?: string })[] {
    const terms = (query.slice(0, 256).match(/"[^"]+"|\S+/g) ?? [])
      .map(term => term.replace(/^"|"$/g, '').toLowerCase().replace(/\s+/g, ' ').trim()).filter(Boolean);
    // A trigram narrows candidates; exact checks preserve short terms, quoted
    // phrases, punctuation, and matches split across heading and body.
    const grams = terms.map(term => [...term]).filter(chars => chars.length >= 3 && !chars.includes('\0'))
      .map(chars => `"${chars.slice(0, 3).join('').replaceAll('"', '""')}"`);
    const where = id ? 'WHERE id=?' : grams.length ? 'WHERE rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)' : '';
    const rows = this.db.prepare(`SELECT id,title,updatedAt${terms.length ? ',body,heading' : ''} FROM threads ${where} ORDER BY updatedAt DESC`)
      .iterate(...(id ? [id] : grams.length ? [grams.join(' AND ')] : []));
    const result: (ThreadChoice & { excerpt?: string })[] = [];
    for (const row of rows) {
      const choice = { id: String(row.id), title: String(row.title), updatedAt: String(row.updatedAt) };
      if (!terms.length) { result.push(choice); continue; }
      const text = String(row.body), lower = text.toLowerCase(), heading = String(row.heading).toLowerCase();
      if (!terms.every(term => heading.includes(term) || lower.includes(term))) continue;
      const match = terms.map(term => lower.indexOf(term)).filter(index => index >= 0).sort((a, b) => a - b)[0];
      const start = Math.max(0, (match ?? 0) - 60);
      result.push({ ...choice, excerpt: `${start ? '…' : ''}${text.slice(start, start + 220)}${text.length > start + 220 ? '…' : ''}` });
    }
    return result;
  }
}
