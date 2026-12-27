import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { RpcClient, JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { logTool, type RunSource } from './tool-telemetry.js';
import { recordUsage } from '../shared/token-usage.js';
import type { ChatMessage, Snapshot, ToolOperation } from '../shared/protocol.js';
import { saveModelSelection, type ModelSelection } from './models.js';
import type { ThreadStore } from './threads.js';
import { photoId, type PhotoContent } from './photos.js';
import { ResponseImages } from './response-images.js';
import { notificationSummary } from '../shared/notification-summary.js';
import { parseClientContext, type ClientContext } from '../shared/client-context.js';

export type Agent = Pick<RpcClient, 'onEvent' | 'getSessionStats' | 'getState' | 'getEntries' | 'prompt' | 'clearQueue' | 'abort' | 'stop' | 'getAvailableModels' | 'setModel' | 'switchSession'> & Partial<Pick<RpcClient, 'setSessionName'>> & { hasExited?(): boolean };
export type RestartBlocker = 'busy' | 'unconfirmed';
const clip = (text: string) => text.length > 24000 ? text.slice(0, 24000) + '\n[display truncated]' : text;
function contentText(content: unknown): string {
  if (typeof content === 'string') return clip(content);
  if (!Array.isArray(content)) return '';
  return clip(content.filter(b => b.type === 'text').map(b => b.text).join('\n'));
}
export function displayMessage(message: unknown, id: number): ChatMessage | undefined {
  if (!message || typeof message !== 'object') return;
  const m = message as Record<string, unknown>;
  if (m.role === 'system' || m.display === false) return;
  return {
    id, role: String(m.role ?? 'message'),
    text: contentText(m.content) || String(m.summary ?? m.output ?? ''),
    details: '',
    error: typeof m.errorMessage === 'string' ? m.errorMessage : m.isError ? 'Tool failed' : undefined,
  };
}

// One controller owns one pi session. Browser connections never own the agent.
export class Workspace {
  state: Snapshot = { messages: [], liveText: '', tools: {}, busy: false, available: true, model: '', models: [], modelSource: 'pi', modelChanging: false, notice: '', threadId: '', threads: [], threadChanging: false };
  modelRevision = randomUUID();
  private listeners = new Set<() => void>();
  private nextId = 0;
  private blocks = new Map<number, string>();
  private finalSummary = '';
  private marker: string;
  readonly responseImages = new ResponseImages();
  private photos = new Map<string, Buffer>();
  photo(id: string) { return this.photos.get(id); }
  private unsubscribe: () => void;
  private stopping = false;
  private cancelBackground?: () => Promise<void>;
  background(id: string, cancel: () => Promise<void>) {
    this.state.backgroundRun = { id, stopping: false };
    this.cancelBackground = cancel;
    this.state.notice = 'Background run. You can watch or stop it; continuation is available after shutdown.';
    this.changed();
  }
  stoppingBackground() {
    if (this.state.backgroundRun) this.state.backgroundRun.stopping = true;
    this.state.notice = 'Stopping background agent… Waiting for confirmed process exit.';
    this.changed();
  }
  async rename(title: string) {
    if (!this.state.available || !this.idle || !this.agent.setSessionName || this.draining()) throw new Error('Thread unavailable');
    this.state.threadChanging = true;
    this.changed();
    try {
      await this.agent.setSessionName(title);
      this.updateTitle(title);
    } finally { this.state.threadChanging = false; this.changed(); }
  }
  private updateTitle(title: string) {
    this.state.threads = this.state.threads.map(t => t.id === this.state.threadId ? { ...t, title } : t);
  }
  private runSource: RunSource = 'interactive';
  async startBackground(text: string, title?: string, source: Exclude<RunSource, 'interactive'> = 'manual') {
    if (!this.state.backgroundRun) throw new Error('Not a background workspace');
    this.runSource = source;
    if (title) {
      if (!this.agent.setSessionName) throw new Error('Session naming unsupported');
      await this.agent.setSessionName(title);
    }
    return this.submit(text);
  }
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(private agent: Agent, private stateDir: string, private selection: ModelSelection = { source: 'pi' }, private threads?: ThreadStore, private managed = false, private setClientContext?: (context: ClientContext | undefined) => Promise<void>, private draining = () => false) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.marker = join(stateDir, 'run-active');
    if (existsSync(this.marker)) this.state.notice = 'The previous run was interrupted. Inspect files before retrying; nothing was automatically resubmitted.';
    this.unsubscribe = agent.onEvent(event => {
      try { this.event(event); } catch { this.fail(); }
    });
  }

  async initialize() {
    // RPC returns full models; Pi 1.3's ModelInfo declaration omits input.
    this.state.models = (await this.agent.getAvailableModels()).map(model => ({ provider: model.provider, id: model.id, images: 'input' in model && Array.isArray(model.input) && model.input.includes('image') }));
    this.state.modelSource = this.selection.source;
    let state = await this.agent.getState();
    const desired = this.selection.model;
    if (desired) {
      if (!this.state.models.some(m => m.provider === desired.provider && m.id === desired.id)) {
        throw new Error(`Selected model is unavailable: ${desired.provider}/${desired.id}. Check provider login or model configuration.`);
      }
      if (state.model?.provider !== desired.provider || state.model?.id !== desired.id) {
        await this.agent.setModel(desired.provider, desired.id);
        state = await this.agent.getState();
      }
      if (state.model?.provider !== desired.provider || state.model?.id !== desired.id) throw new Error('Pi did not activate the selected model');
    }
    this.state.model = state.model ? `${state.model.provider}/${state.model.id}` : 'No model configured';
    if (this.threads) {
      if (!state.sessionFile) throw new Error('Pi has no persistent session');
      if (!this.managed) this.threads.remember(state.sessionFile);
      this.state.threadId = this.threads.id(state.sessionFile);
      if (!this.managed) this.state.threads = await this.threads.list();
    }
    await this.loadHistory();
    await this.refreshContext();
    this.heartbeat = setInterval(() => {
      void this.agent.getState().catch(() => this.fail());
    }, 5000);
    this.heartbeat.unref();
  }

  private contextRevision = 0;
  private async refreshContext() {
    const revision = ++this.contextRevision;
    // Older external Pi versions may not report context usage.
    let usage;
    try { usage = (await this.agent.getSessionStats()).contextUsage; } catch { /* unavailable */ }
    if (revision === this.contextRevision) this.state.contextUsage = usage;
  }

  private async loadHistory() {
    // Follow the active branch, retaining pre-compaction messages for display.
    const { entries, leafId } = await this.agent.getEntries();
    const byId = new Map(entries.map(e => [e.id, e]));
    const branch = [];
    let cursor = leafId;
    const visited = new Set<string>();
    while (cursor) {
      if (visited.has(cursor)) throw new Error('Invalid cyclic session history');
      visited.add(cursor);
      const entry = byId.get(cursor);
      if (!entry) break;
      branch.push(entry);
      cursor = entry.parentId;
    }
    this.state.messages = [];
    delete this.state.usage;
    this.photos.clear();
    this.responseImages.clear();
    this.state.liveText = '';
    this.state.tools = {};
    this.blocks.clear();
    for (const entry of branch.reverse()) {
      if (entry.type === 'message') this.append(entry.message);
    }
    this.interruptTools();
    this.pruneImages();
  }

  get idle() { return !this.state.backgroundRun && !this.state.busy && !this.stopping && !this.state.modelChanging && !this.state.threadChanging; }
  get restartBlocker(): RestartBlocker | undefined {
    if (this.closingAgent) return 'busy';
    if (!this.state.available) return this.agent.hasExited?.() === true ? undefined : 'unconfirmed';
    if (!this.idle) return 'busy';
  }

  searchThreads(query: string) { return this.threads?.list(query) ?? Promise.resolve([]); }
  assertThread(id: unknown) {
    if (this.threads && id !== this.state.threadId) throw new Error('The active thread changed. Review the selected thread before retrying.');
  }

  async switchThread(targetId?: string) {
    if (!this.threads || this.managed) throw new Error('Thread switching is unavailable');
    if (!this.state.available) throw new Error('Pi is unavailable');
    if (this.state.busy || this.stopping || this.state.modelChanging || this.state.threadChanging) throw new Error('Wait until the current operation finishes before switching threads');
    // Validate client filenames before issuing any RPC; never accept arbitrary paths.
    let target: string | undefined;
    try { target = targetId === undefined ? undefined : this.threads.path(targetId); }
    catch { throw new Error('Thread is unavailable'); }
    if (targetId === this.state.threadId) return;
    this.contextRevision++;
    delete this.state.contextUsage;
    this.state.threadChanging = true;
    this.changed();
    try {
      target ??= this.threads.create();
      const previous = this.state.threadId ? this.threads.livePath(this.state.threadId) : undefined;
      const result = await this.agent.switchSession(target);
      if (result.cancelled) throw new Error('Thread switch was cancelled');
      let state = await this.agent.getState();
      if (state.sessionFile !== target) throw new Error('Thread switch was not confirmed');
      // A saved/environment model is workspace-wide, not silently overridden by
      // the older model recorded inside a resumed session.
      if (this.selection.model) {
        const { provider, id } = this.selection.model;
        if (state.model?.provider !== provider || state.model?.id !== id) {
          await this.agent.setModel(provider, id);
          state = await this.agent.getState();
        }
        if (state.model?.provider !== provider || state.model?.id !== id) throw new Error('Model was not restored');
      }
      await this.loadHistory();
      const catalog = await this.threads.list();
      this.threads.remember(target);
      this.state.threadId = this.threads.id(target);
      await this.refreshContext();
      if (previous && !existsSync(previous)) this.threads.forget(previous);
      this.finalSummary = '';
      this.state.threads = catalog;
      this.state.model = state.model ? `${state.model.provider}/${state.model.id}` : 'No model configured';
    } catch {
      this.fail();
      delete this.state.usage;
      this.state.messages = [];
      this.state.liveText = '';
      this.state.tools = {};
      this.state.notice = 'Could not confirm and save the thread switch. Restart the service before sending another prompt.';
      throw new Error(this.state.notice);
    } finally { this.state.threadChanging = false; this.changed(); }
  }

  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() {
    this.state.threads = this.state.threads.map(thread => thread.id === this.state.threadId
      ? { ...thread, notificationSummary: this.state.busy ? undefined : this.finalSummary || undefined }
      : thread);
    this.pruneImages();
    for (const listener of this.listeners) listener();
  }
  private pruneImages() {
    this.responseImages.retain(new Set(this.state.messages.flatMap(m => [...(m.images ?? []), ...(m.tool?.images ?? [])].map(image => image.id))));
  }
  private operation(id: string, name: string, args: unknown = {}): ToolOperation {
    const existing = this.state.messages.find(m => m.tool?.id === id)?.tool;
    if (existing) return existing;
    let budget = 48000;
    const bounded = (value: unknown, depth = 0): unknown => {
      if (budget <= 0) return '[display truncated]';
      if (typeof value === 'string') {
        const text = value.slice(0, Math.min(24000, budget));
        budget -= text.length;
        return text.length < value.length ? text + '\n[display truncated]' : text;
      }
      if (depth > 6) return '[display truncated]';
      if (Array.isArray(value)) return value.slice(0, 100).map(v => bounded(v, depth + 1));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 100).map(([k, v]) => [k, bounded(v, depth + 1)]));
      return value;
    };
    const tool: ToolOperation = { id, name, args: bounded(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>, output: '', status: 'pending' };
    this.state.messages = [...this.state.messages, { id: ++this.nextId, role: 'tool', text: '', details: '', tool }].slice(-200);
    return tool;
  }
  private interruptTools() {
    for (const message of this.state.messages) {
      if (message.tool && ['pending', 'running'].includes(message.tool.status)) {
        message.tool.status = 'interrupted';
        if (message.tool.startedAt) message.tool.endedAt = Date.now();
      }
    }
    for (const tool of Object.values(this.state.tools)) {
      if (tool.status === 'interrupted') logTool(tool, this.state.model, this.runSource);
    }
    this.state.tools = {};
  }
  private append(message: unknown) {
    const raw = message as { usage?: unknown; role?: string; toolCallId?: string; toolName?: string; isError?: boolean; content?: unknown };
    if (raw?.role === 'assistant') this.state.usage = recordUsage(this.state.usage, raw.usage);
    if (raw?.role === 'toolResult' && raw.toolCallId) {
      const tool = this.operation(raw.toolCallId, raw.toolName ?? 'Tool');
      tool.output = contentText(raw.content);
      tool.images = this.responseImages.collect(raw.content);
      tool.status = raw.isError ? 'failed' : 'succeeded';
      return;
    }
    const display = displayMessage(message, ++this.nextId);
    if (display) {
      const content = (message as { content?: unknown }).content;
      if (display.role === 'user' && Array.isArray(content)) {
        const photos: { id: string; url: string }[] = [];
        for (const block of content) {
          if (block.type !== 'image' || block.mimeType !== 'image/jpeg' || typeof block.data !== 'string' || block.data.length > 6 * 1024 * 1024) continue;
          const data = Buffer.from(block.data, 'base64');
          const id = photoId(data);
          this.photos.set(id, data);
          photos.push({ id, url: `/photos/${id}` });
        }
        if (photos.length) display.photos = photos;
      }
      if (display.role !== 'user') display.images = this.responseImages.collect(content);
      if (display.text || display.photos?.length || display.images?.length || display.error || display.role !== 'assistant') {
        this.state.messages = [...this.state.messages, display].slice(-200);
      }
      if (raw.role === 'assistant' && Array.isArray(raw.content)) {
        for (const block of raw.content) {
          if (block.type === 'toolCall') this.operation(block.id, block.name, block.arguments);
        }
      }
      const retained = new Set(this.state.messages.flatMap(m => m.photos?.map(p => p.id) ?? []));
      for (const id of this.photos.keys()) if (!retained.has(id)) this.photos.delete(id);
      this.pruneImages();
    }
  }
  private fail() {
    this.finalSummary = '';
    this.state.available = false;
    this.state.busy = false;
    this.interruptTools();
    this.state.notice = 'Pi is unavailable. The run may be interrupted; restart the service and inspect files before retrying.';
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.changed();
  }
  private event(event: JsonAgentSessionEvent) {
    if (this.state.threadChanging) return;
    switch (event.type) {
      case 'session_info_changed': if (event.name) this.updateTitle(event.name); break;
      case 'agent_start': this.finalSummary = ''; this.state.busy = true; break;
      case 'message_start':
        if (event.message.role === 'assistant') { this.finalSummary = ''; this.blocks.clear(); this.state.liveText = ''; }
        break;
      case 'message_update': {
        const e = event.assistantMessageEvent;
        if (e.type === 'text_delta') this.blocks.set(e.contentIndex, clip((this.blocks.get(e.contentIndex) ?? '') + e.delta));
        if (e.type === 'text_end') this.blocks.set(e.contentIndex, clip(e.content));
        this.state.liveText = [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join('\n');
        break;
      }
      case 'message_end':
        if (event.message.role === 'user') {
          const title = contentText(event.message.content).replace(/\s+/g, ' ').slice(0, 100) || 'New thread';
          this.state.threads = this.state.threads.map(thread => thread.id !== this.state.threadId ? thread : {
            ...thread, updatedAt: new Date().toISOString(),
            title: !this.state.messages.length && thread.title === 'New thread' ? title : thread.title,
          });
        }
        this.append(event.message);
        if (event.message.role === 'assistant') {
          // Tool-call turns, errors and aborted responses are not final answers.
          this.finalSummary = event.message.stopReason === 'stop'
            ? notificationSummary(contentText(event.message.content)) : '';
          this.state.liveText = ''; this.blocks.clear();
        }
        break;
      case 'tool_execution_start': {
        const tool = this.operation(event.toolCallId, event.toolName, event.args);
        tool.status = 'running';
        tool.startedAt = Date.now();
        this.state.tools[event.toolCallId] = tool;
        break;
      }
      case 'tool_execution_update': {
        const tool = this.state.tools[event.toolCallId];
        if (tool) tool.output = contentText(event.partialResult.content);
        break;
      }
      case 'tool_execution_end': {
        const tool = this.operation(event.toolCallId, event.toolName);
        tool.output = contentText(event.result.content);
        tool.images = this.responseImages.collect(event.result.content);
        tool.status = event.isError ? 'failed' : 'succeeded';
        tool.endedAt = Date.now();
        if (this.state.tools[event.toolCallId] === tool) logTool(tool, this.state.model, this.runSource);
        delete this.state.tools[event.toolCallId];
        break;
      }
      case 'compaction_end':
      case 'turn_end':
        void this.refreshContext().then(() => this.changed());
        break;
      case 'agent_settled':
        void this.refreshContext().then(() => this.changed());
        if (event.aborted) this.finalSummary = '';
        this.state.busy = false;
        this.state.liveText = '';
        this.blocks.clear();
        this.interruptTools();
        if (existsSync(this.marker)) unlinkSync(this.marker);
        break;
    }
    this.changed();
    if (!this.managed && this.threads && (event.type === 'message_end' || event.type === 'agent_settled')) {
      const id = this.state.threadId;
      const file = this.threads.livePath(id);
      if (existsSync(file)) {
        this.threads.remember(file);
        void this.threads.list().then(catalog => {
          if (this.state.threadId === id) { this.state.threads = catalog; this.changed(); }
        }).catch(() => this.fail());
      }
    }
  }

  async setModel(provider: string, modelId: string) {
    if (this.state.backgroundRun) throw new Error('Background runs are view-only; stop or wait for completion');
    if (!this.state.available) throw new Error('Pi is unavailable');
    if (this.state.modelSource === 'environment') throw new Error('Model is locked by AGENT_PROVIDER/AGENT_MODEL; remove the environment override to select it here');
    if (this.state.busy || this.stopping || this.state.modelChanging || this.state.threadChanging) throw new Error('Wait until the current operation finishes before switching models');
    if (!this.state.models.some(m => m.provider === provider && m.id === modelId)) throw new Error('Model is not in the available catalog');
    // Global guard covers all tabs: a prompt cannot race a model change.
    this.state.modelChanging = true;
    this.changed();
    try {
      await this.agent.setModel(provider, modelId);
      const state = await this.agent.getState();
      if (state.model?.provider !== provider || state.model?.id !== modelId) throw new Error('Model switch was not confirmed');
      saveModelSelection(this.stateDir, { provider, id: modelId });
      this.state.model = `${provider}/${modelId}`;
      await this.refreshContext();
      this.state.modelSource = 'saved';
      this.selection = { source: 'saved', model: { provider, id: modelId } };
      this.modelRevision = randomUUID();
    } catch {
      // Switching may have succeeded even if RPC or the persistence write failed.
      // Do not allow a prompt under an uncertain model or silently lose the choice.
      this.fail();
      this.state.notice = 'Could not confirm and save the model choice. Restart the service before sending another prompt.';
      throw new Error(this.state.notice);
    } finally {
      this.state.modelChanging = false;
      this.changed();
    }
  }

  async prompt(text: string, images: PhotoContent[] = [], clientContext?: ClientContext) {
    if (this.state.backgroundRun) throw new Error('Background runs are view-only; stop or wait for completion');
    return this.submit(text, images, clientContext);
  }
  private async submit(text: string, images: PhotoContent[] = [], clientContext?: ClientContext) {
    if (this.draining()) throw new Error('Server restart queued; retry after reconnecting');
    const context = parseClientContext(clientContext);
    if (!this.state.available) throw new Error('Pi is unavailable');
    if (this.state.busy || this.stopping || this.state.modelChanging || this.state.threadChanging) throw new Error('A run, model change, or thread change is already active');
    if (images.length && !this.state.models.some(m => `${m.provider}/${m.id}` === this.state.model && m.images)) throw new Error('This model cannot accept photos. Choose an image-capable model.');
    // Slash commands / extensions need additional UI semantics; not exposed in v1.
    if (text.trimStart().startsWith('/')) throw new Error('Slash commands are not supported in this first version');
    writeFileSync(this.marker, new Date().toISOString(), { mode: 0o600 });
    this.finalSummary = '';
    this.state.busy = true;
    this.state.notice = this.state.backgroundRun ? 'Background run. Watch or Stop; continue after confirmed shutdown.' : '';
    this.changed();
    try {
      await this.setClientContext?.(context);
      await this.agent.prompt(text, images.length ? images : undefined);
    }
    catch {
      // A timeout can mean pi accepted the prompt: fail closed, never auto-resend.
      this.fail();
      throw new Error('Prompt status is uncertain. Reconnect or restart, inspect history, and do not blindly resend.');
    }
  }

  async abort() {
    if (this.cancelBackground) { await this.cancelBackground(); this.stoppingBackground(); return; }
    return this.abortAgent();
  }
  private async abortAgent() {
    if (this.stopping) throw new Error('Stop is already pending');
    if (this.state.threadChanging || this.state.modelChanging) throw new Error('Wait until switching finishes');
    this.stopping = true;
    try { await this.agent.clearQueue(); await this.agent.abort(); }
    catch { this.fail(); throw new Error('Could not confirm cancellation'); }
    finally { this.stopping = false; this.changed(); }
  }

  ownershipLost() {
    this.fail();
    void this.close().catch(() => { /* Keep unavailable; never resume after losing ownership. */ });
  }

  private closePromise?: Promise<void>;
  private closingAgent = false;
  close(): Promise<void> { return this.closePromise ??= this.shutdown(); }
  private async shutdown() {
    this.closingAgent = true;
    try {
      this.state.available = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.state.busy) {
        try { await this.abortAgent(); } catch { /* Keep interruption marker. */ }
      }
      this.unsubscribe();
      this.interruptTools();
      await this.agent.stop();
    } finally { this.closingAgent = false; }
  }
}
