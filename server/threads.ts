import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { ThreadIndex, sessionHeader } from './thread-index.js';

// Pi JSONL files remain authoritative. The index can be discarded and rebuilt.
export class ThreadStore {
  readonly directory: string;
  get sessionSharingWarning() { return this.native ? 'Shared Pi sessions (PoC): close terminal Pi before opening a chat here. Stop Nookframe before resuming in Pi; closing this tab does not stop agents.' : undefined; }
  private preference: string;
  private nativePaths = new Map<string, string>();
  private nativeId(path: string) { return `${createHash('sha256').update(resolve(path)).digest('hex')}.jsonl`; }
  private index: ThreadIndex;
  private validate(path: string) {
    const root = this.native ? resolve(this.native.root) : this.directory;
    if (realpathSync(root) !== root) throw new Error('Invalid thread');
    const rel = relative(root, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Invalid thread');
    let current = root;
    for (const part of rel.split('/')) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Invalid thread');
    }
    if (!lstatSync(path).isFile()) throw new Error('Invalid thread');
    const header = sessionHeader(path);
    if (header.type !== 'session' || typeof header.id !== 'string' || !isAbsolute(header.cwd ?? '') ||
        (!this.native && (dirname(path) !== root || header.cwd !== this.cwd))) throw new Error('Invalid thread');
    return header;
  }
  workingDirectory(file: string) {
    if (!this.native || this.drafts.has(file)) return this.cwd;
    return this.validate(file).cwd;
  }
  sessionDirectory(file: string) { return this.native ? dirname(file) : this.directory; }
  // Only paths allocated by this process may exist before Pi persists them.
  private drafts = new Set<string>();
  livePath(id: string): string {
    if (!id || basename(id) !== id || !id.endsWith('.jsonl')) throw new Error('Invalid thread');
    const path = this.native ? this.nativePaths.get(id) : join(this.directory, id);
    if (!path) throw new Error('Unknown thread; refresh the session list');
    if (this.drafts.has(path) && !lstatSync(path, { throwIfNoEntry: false })) return path;
    return this.path(id);
  }
  forget(path: string) { this.drafts.delete(path); }
  constructor(directory: string, private cwd: string, stateDir: string, private native?: { root: string; flat: boolean }) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.directory = realpathSync(directory);
    this.cwd = resolve(cwd);
    this.preference = join(stateDir, native ? 'active-pi-thread.json' : 'active-thread.json');
    const scope = createHash('sha256').update(JSON.stringify([this.directory, this.cwd, native])).digest('hex');
    this.index = new ThreadIndex(join(stateDir, `threads-v1-${scope}.sqlite`));
  }
  path(id: string): string {
    if (!id || basename(id) !== id || !id.endsWith('.jsonl')) throw new Error('Invalid thread');
    const path = this.native ? this.nativePaths.get(id) : join(this.directory, id);
    if (!path) throw new Error('Unknown thread; refresh the session list');
    this.validate(path);
    this.drafts.delete(path); // Once persisted, a missing file must fail closed.
    return path;
  }
  id(path: string): string {
    const id = this.native ? this.nativeId(path) : basename(path);
    if (resolve(path) !== this.livePath(id)) throw new Error('Session is outside web threads');
    return id;
  }
  create(): string {
    const directory = this.native
      ? this.native.flat ? this.native.root : join(this.native.root, `--${this.cwd.replace(/^[/\\\\]/, '').replace(/[/\\\\:]/g, '-')}--`)
      : this.directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (this.native && realpathSync(directory) !== resolve(directory)) throw new Error('Symlink session directories are not supported');
    const manager = SessionManager.create(this.cwd, directory);
    const path = manager.getSessionFile()!;
    // Reserve an identity, not a file. Pi owns the first write and its timing.
    this.drafts.add(path);
    if (this.native) this.nativePaths.set(this.nativeId(path), path);
    return path;
  }
  async initial(): Promise<string> {
    if (this.native) this.discover();
    if (existsSync(this.preference)) {
      try { return this.path(JSON.parse(readFileSync(this.preference, 'utf8')).file); }
      catch { throw new Error('Cannot restore selected thread. Repair active-thread.json or restore its session file; refusing to start another thread silently.'); }
    }
    // Upgrade the original fixed session without modifying its conversation.
    const legacy = this.native ? undefined : SessionManager.findById(this.cwd, 'workspace', this.directory);
    if (legacy) return this.path(basename(legacy));
    const cached = this.cached();
    const existing = cached.length ? cached : await this.list();
    return existing.length ? this.path(existing[0].id) : this.create();
  }
  remember(path: string) {
    const file = this.id(path);
    if (!existsSync(path)) return; // Never persist a dangling selection.
    const temporary = `${this.preference}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ file }) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.preference);
    } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }
  delete(id: string) {
    const file = this.livePath(id);
    // Clear legacy selection first: a failed unlink must not leave a dangling
    // preference that prevents startup. Other sessions remain discoverable.
    if (existsSync(this.preference) && JSON.parse(readFileSync(this.preference, 'utf8')).file === id) unlinkSync(this.preference);
    if (existsSync(file)) unlinkSync(file);
    this.forget(file);
    this.index.delete(id);
  }
  private discover() {
    const root = this.native ? resolve(this.native.root) : this.directory;
    const files = new Map<string, string>();
    if (!existsSync(root)) return files;
    if (realpathSync(root) !== root) throw new Error('Symlink session roots are not supported');
    const dirs = !this.native || this.native.flat ? [root] : readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => join(root, entry.name));
    for (const dir of dirs) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const path = join(dir, entry.name);
        const id = this.native ? this.nativeId(path) : entry.name;
        files.set(id, path);
        if (this.native) this.nativePaths.set(id, path);
      }
    }
    return files;
  }
  cached() {
    const files = this.discover();
    return this.index.list().filter(({ id }) => {
      try { return files.has(id) && this.index.current(id, files.get(id)!); }
      catch { return false; }
    });
  }
  async refresh(id: string) {
    const path = this.livePath(id);
    if (!existsSync(path)) return;
    await this.index.update(id, path, () => this.validate(path), !!this.native);
    return this.index.list('', id)[0];
  }
  private pending?: Promise<void>;
  private async reconcile() {
    const files = this.discover();
    for (const id of this.index.ids()) if (!files.has(id)) this.index.delete(id);
    for (const [id, path] of files) {
      try { await this.index.update(id, path, () => this.validate(path), !!this.native); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') throw error;
        this.index.delete(id); // Foreign, malformed, or disappeared during discovery.
      }
    }
  }
  async list(query = '') {
    this.pending ??= this.reconcile().finally(() => { this.pending = undefined; });
    await this.pending;
    return this.index.list(query);
  }
}
