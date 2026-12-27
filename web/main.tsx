import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { BuildInfo } from './BuildInfo';
import { TakeoverPanel } from './TakeoverPanel';
import { ThreadSearch } from './ThreadSearch';
import { ThreadSelect } from './ThreadSelect';
import { ModelPicker } from './ModelPicker';
import type { Snapshot, ServerMessage, ModelChoice, ThreadChoice, Takeover } from '../shared/protocol';
import './style.css';
import { cachedShare, type TokenCounts } from '../shared/token-usage';
import { OpenAIQuotaPanel } from './openai-quota';
import { ToolCard } from './ToolCard';
import { useTranscriptScroll } from './useTranscriptScroll';
import { useInputHistory } from './useInputHistory';
import { useMobileReading } from './useMobileReading';
import { AgentPresence } from './AgentPresence';
import { useAttentionNotifications } from './useAttentionNotifications';
import { usePushFocus } from './usePushFocus';
import { useClientContext } from './ClientContext';
import { MessageContent, ResponseImages } from './MessageContent';
import { userAttachments, UserMessageContent } from './UserMessageContent';
import { htmlArtifact, HtmlPreviewPane, publishedHtmlArtifacts, type HtmlArtifact } from './HtmlPreview';
import { PhotoPicker, PhotoPreviews, type DraftPhoto } from './Photos';
import { CommandPreview } from './CommandPreview';
const TerminalPane = lazy(() => import('./TerminalPane').then(module => ({ default: module.TerminalPane })));
const viewShortcut = { 'aria-keyshortcuts': 'Control+Shift+Enter Meta+Shift+Enter', title: 'Switch views: Ctrl+Shift+Enter / ⌘+Shift+Enter' };

const narrow = window.matchMedia('(max-width: 600px)');
function watchWidth(update: () => void) {
  narrow.addEventListener('change', update);
  return () => narrow.removeEventListener('change', update);
}

function initialThread() {
  const thread = new URLSearchParams(location.hash.slice(1)).get('thread');
  if (thread !== null) return thread;
  return '';
}

function App() {
  const mobile = useSyncExternalStore(watchWidth, () => narrow.matches);
  const sharingAcknowledged = useRef(false);
  const viewPicker = useRef<HTMLSelectElement>(null);
  const clientContext = useClientContext();
  const [usageThread, setUsageThread] = useState<string>();
  const [hideTools, setHideTools] = useState(() => {
    try { return localStorage.getItem('nookframe.hideTools') === 'true'; } catch { return false; }
  });
  const [token, setToken] = useState('');
  const [signedIn, setSignedIn] = useState(false);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const retriedSession = useRef(false);
  const [authPending, setAuthPending] = useState(false);
  const [connected, setConnected] = useState(false);
  const [state, setState] = useState<Snapshot>();
  const home = state?.threadListOnly;
  const [unsaved, setUnsaved] = useState<string>();
  const threadTitle = state?.threads.find(thread => thread.id === state.threadId)?.title;
  const runStatus = state?.backgroundRun?.stopping ? 'Stopping…' : state?.busy || state?.backgroundRun ? 'Working' : '';
  const tabThreadTitle = signedIn && state?.threadId ? threadTitle || 'New thread' : '';
  useEffect(() => {
    const chars = Array.from(tabThreadTitle.trim());
    const preview = chars.length > 40 ? chars.slice(0, 39).join('') + '…' : chars.join('');
    document.title = [signedIn && connected && runStatus, preview, 'Nookframe'].filter(Boolean).join(' · ');
  }, [signedIn, connected, runStatus, tabThreadTitle]);
  const [unread, setUnread] = useState<Set<string>>(new Set());
  const catalog = useRef<ThreadChoice[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[state?.threadId ?? ''] ?? '';
  const inputHistory = useInputHistory(state?.threadId, draft, state?.messages ?? [], text => {
    setDrafts(current => ({ ...current, [state?.threadId ?? '']: text }));
  });
  const [photoDrafts, setPhotoDrafts] = useState<Record<string, DraftPhoto[]>>({});
  const photos = photoDrafts[state?.threadId ?? ''] ?? [];
  const [uploading, setUploading] = useState(false);
  const upload = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [renaming, setRenaming] = useState(false);
  async function renameThread(id: string, current: string) {
    const title = window.prompt('Rename thread (1–100 characters)', current)?.trim();
    if (!title || title === current) return;
    setRenaming(true);
    setError('');
    try {
      const response = await fetch(`/api/threads/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
      });
      if (!response.ok) setError((await response.json()).error || 'Cannot rename thread.');
    } catch { setError('Rename not confirmed. Check the thread title before retrying.'); }
    finally { setRenaming(false); }
  }
  const [lockedThreadId, setLockedThreadId] = useState<string>();
  const [takeovers, setTakeovers] = useState<{ incoming: Takeover[]; outgoing?: Takeover; problem?: string }>({ incoming: [] });
  const [takeoverError, setTakeoverError] = useState('');
  const takeoverTarget = useRef<string | undefined>(undefined);
  const openedTakeovers = useRef(new Set<string>());
  const [pending, setPending] = useState(false);
  const [tab, setTab] = useState<'chat' | 'terminal' | 'preview' | 'settings'>('chat');
  const [terminalOpened, setTerminalOpened] = useState(false);
  const [commandPreview, setCommandPreview] = useState<string>();
  const [previewByThread, setPreviewByThread] = useState<Record<string, string>>({});
  const htmlArtifacts = useMemo(() => {
    const artifacts = new Map<string, HtmlArtifact>();
    for (const message of state?.messages ?? []) {
      if (message.tool) continue;
      if (message.role === 'assistant') {
        for (const artifact of publishedHtmlArtifacts(message.text)) artifacts.set(artifact.downloadUrl, artifact);
      } else if (message.role === 'user') {
        for (const file of userAttachments(message.text).files) {
          const artifact = htmlArtifact(file.name, file.url);
          if (artifact) artifacts.set(artifact.downloadUrl, artifact);
        }
      }
    }
    return [...artifacts.values()].reverse();
  }, [state?.messages]);
  const selectedPreview = htmlArtifacts.find(artifact => artifact.downloadUrl === previewByThread[state?.threadId ?? '']);
  const previewTab = useRef<HTMLButtonElement>(null);
  function clearJobDestination() {
    setCommandPreview(undefined);
    if (location.hash === '#terminal' || location.hash.startsWith('#command-run=')) {
      const thread = activeThread.current;
      history.replaceState(null, '', `${location.pathname}${location.search}${thread ? `#thread=${encodeURIComponent(thread)}` : ''}`);
    }
  }
  function openPreview(artifact: HtmlArtifact) {
    if (!state?.threadId) return;
    clearJobDestination();
    setPreviewByThread(current => ({ ...current, [state.threadId]: artifact.downloadUrl }));
    if (tab !== 'preview') {
      setTab('preview');
      (mobile ? viewPicker : previewTab).current?.focus();
    }
  }
  const socket = useRef<WebSocket | null>(null);
  const activeThread = useRef(initialThread());
  const [lastViewed, setLastViewed] = useState<string>();
  const historyTarget = useRef<string | null>(null);
  const [historyChange, setHistoryChange] = useState(0);
  const startRequest = useRef<string | undefined>((() => {
    try { return sessionStorage.getItem('nookframe.startRequest') ?? undefined; }
    catch { return undefined; }
  })());
  function rememberStart(id?: string) {
    startRequest.current = id;
    try {
      if (id) sessionStorage.setItem('nookframe.startRequest', id);
      else sessionStorage.removeItem('nookframe.startRequest');
    } catch { /* Reconnect recovery still works within this page. */ }
  }
  const [attentionTarget, setAttentionTarget] = useState<string>();
  usePushFocus(socket.current, connected, state?.threadId, tab === 'chat');
  const attention = useAttentionNotifications(state?.threadId, tab === 'chat', id => {
    setTab('chat'); setAttentionTarget(id);
  }, signedIn);
  const sent = useRef<{ id: string; type: string; text?: string; threadId: string; photos?: string[]; decision?: string } | null>(null);
  function rememberSelection(threadId: string, listCapable = false) {
    activeThread.current = threadId;
    if (historyTarget.current !== null || location.hash === '#terminal' || location.hash.startsWith('#command-run=')) return;
    const base = `${location.pathname}${location.search}`;
    const url = threadId ? `${base}#thread=${encodeURIComponent(threadId)}` : base;
    if (listCapable && threadId) {
      setLastViewed(threadId);
      // Keep one conversation entry above the list, including on direct links.
      // Switching threads replaces that entry; snapshots and reloads never stack it.
      if (!history.state?.nookframeThread) {
        history.replaceState(null, '', base);
        history.pushState({ nookframeThread: true }, '', url);
      } else if (initialThread() !== threadId) history.replaceState(history.state, '', url);
    } else if (initialThread() !== threadId || history.state?.nookframeThread) history.replaceState(null, '', url);
  }
  const composer = useRef<HTMLTextAreaElement>(null);
  const terminalTab = useRef<HTMLButtonElement>(null);
  const focusChatOnSwitch = useRef(false);
  useEffect(() => {
    if (!signedIn || checkingAuth) return;
    function toggleView(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) ||
        !event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229 ||
        document.querySelector('dialog[open], [aria-modal="true"], :popover-open')) return;
      event.preventDefault();
      // Capture before xterm can send the shortcut to the shell.
      event.stopPropagation();
      if (event.repeat) return;
      if (tab === 'chat') {
        terminalTab.current?.focus();
        setTerminalOpened(true);
        setTab('terminal');
      } else {
        focusChatOnSwitch.current = true;
        setTab('chat');
      }
    }
    window.addEventListener('keydown', toggleView, true);
    return () => window.removeEventListener('keydown', toggleView, true);
  }, [signedIn, checkingAuth, tab]);
  useEffect(() => {
    if (!signedIn || checkingAuth || tab !== 'chat') return;
    function focusComposer(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) ||
        event.shiftKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      const input = composer.current;
      if (!input || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      if (!event.repeat) input.focus();
    }
    window.addEventListener('keydown', focusComposer);
    return () => window.removeEventListener('keydown', focusComposer);
  }, [signedIn, checkingAuth, tab]);
  // Finish autosizing before the transcript hook measures its viewport. The
  // temporary zero height can clamp scrollTop even if the final height is unchanged.
  useLayoutEffect(() => {
    if (tab !== 'chat' || !composer.current) return;
    composer.current.style.height = '0px';
    composer.current.style.height = `${Math.min(144, Math.max(44, composer.current.scrollHeight + 2))}px`;
  }, [draft, tab, signedIn, home]);
  const scroll = useTranscriptScroll(signedIn && !checkingAuth && tab === 'chat' && !!state && !home, state?.threadId);
  const [composerFocused, setComposerFocused] = useState(false);
  const reading = useMobileReading(signedIn && !checkingAuth && tab === 'chat', state?.threadId,
    composerFocused || uploading || photos.length > 0 || !!draft || pending || !connected || !!error || !!state?.notice,
    scroll.transcript, scroll.preservePosition);
  useLayoutEffect(() => {
    if (tab !== 'chat' || !focusChatOnSwitch.current) return;
    focusChatOnSwitch.current = false;
    composer.current?.focus({ preventScroll: true });
  }, [tab]);

  function lock() {
    inputHistory.reset();
    setSignedIn(false); setConnected(false); setState(undefined); setDrafts({}); setUnsaved(undefined);
    sharingAcknowledged.current = false;
    setTerminalOpened(false); setPreviewByThread({}); setTab('chat'); setToken('');
    sent.current = null; setPending(false);
    upload.current?.abort(); setPhotoDrafts({});
    catalog.current = []; setUnread(new Set());
    attention.clear(); setAttentionTarget(undefined); setLastViewed(undefined); historyTarget.current = null;
    setLockedThreadId(undefined); setTakeovers({ incoming: [] });
    setTakeoverError(''); takeoverTarget.current = undefined;
  }

  useEffect(() => {
    if (!checkingAuth) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch('/auth/session', { signal: controller.signal });
        if (!response.ok) throw new Error();
        const session = await response.json();
        if (disposed) return;
        if (session.authenticated === true) setSignedIn(true);
        else if (retriedSession.current) lock();
        setCheckingAuth(false); setError('');
      } catch {
        if (!disposed) { setError('Waiting for the workspace to reconnect…'); retry = setTimeout(check, 2000); }
      }
    }
    void check();
    return () => { disposed = true; controller.abort(); clearTimeout(retry); };
  }, [checkingAuth]);

  async function authenticate(action: 'login' | 'logout') {
    setAuthPending(true); setError('');
    try {
      const response = await fetch(`/auth/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action === 'login' ? { token } : {}) });
      if (!response.ok) throw new Error(response.status === 401 ? 'Invalid access token' : 'Sign-in service unavailable; try again');
      setToken('');
      if (action === 'login') setSignedIn(true);
      else lock();
    } catch (error) { setError(error instanceof Error ? error.message : 'Authentication failed'); }
    finally { setAuthPending(false); }
  }

  useEffect(() => {
    if (!signedIn) return;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout>;
    let delay = 1000;
    function trackThreads(threads: ThreadChoice[], selected: string | undefined) {
      const previous = new Map(catalog.current.map(thread => [thread.id, thread]));
      catalog.current = threads;
      attention.update(threads);
      setUnread(current => {
        const next = new Set(current);
        for (const thread of threads) {
          const old = previous.get(thread.id);
          if (thread.id === selected) next.delete(thread.id);
          else if (old && (old.updatedAt !== thread.updatedAt || (old.busy && !thread.busy))) next.add(thread.id);
        }
        return next;
      });
    }
    function connect() {
      attention.clear();
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      socket.current = ws;
      ws.onopen = () => { if (!disposed) ws.send(JSON.stringify({ type: 'auth', threadId: activeThread.current, startRequestId: startRequest.current })); };
      ws.onmessage = event => {
        if (disposed) return;
        const message = JSON.parse(event.data) as ServerMessage;
        if (message.type === 'snapshot') {
          if (activeThread.current !== undefined && message.state.threadId !== activeThread.current && !message.selected) return;
          if (startRequest.current && message.selected && message.state.threadId) {
            const target = message.state.threadId;
            setDrafts(current => ({ ...current, [target]: current[''] ?? '', '': '' }));
            setPhotoDrafts(current => ({ ...current, [target]: current[''] ?? [], '': [] }));
            if (sent.current?.type === 'prompt' && sent.current.threadId === '') sent.current.threadId = target;
            rememberStart();
          }
          rememberSelection(message.state.threadId, message.state.threadListOnly !== undefined);
          if ((message.selected || message.state.movedTo) && message.state.threadId && message.state.threadId === takeoverTarget.current) {
            setTakeoverError(''); takeoverTarget.current = undefined;
          }
          setLockedThreadId(current => (message.selected && !!message.state.threadId) || current === message.state.threadId ? undefined : current);
          trackThreads(message.state.threads, activeThread.current);
          retriedSession.current = false;
          setConnected(true); delay = 1000;
          setState(sent.current?.type === 'release_thread' && !message.state.threadId ? { ...message.state, notice: 'Thread released. You can open it on another slot now.' } : message.state);
        } else if (message.type === 'takeovers') {
          setTakeovers(current => ({ incoming: message.incoming, outgoing: message.problem ? current.outgoing : message.outgoing, problem: message.problem }));
          if (message.outgoing && ['rejected', 'cancelled', 'failed', 'completed'].includes(message.outgoing.status)) takeoverTarget.current = undefined;
        } else if (message.type === 'threads') {
          trackThreads(message.threads, activeThread.current);
          setState(current => current ? { ...current, threads: message.threads } : current);
        } else if (message.type === 'ack' && message.id === sent.current?.id) {
          const { text: acknowledgedText, threadId, photos: acknowledgedPhotos } = sent.current;
          if (['allow', 'keep', 'cancel'].includes(sent.current.decision ?? '')) takeoverTarget.current = undefined;
          if (acknowledgedPhotos) setPhotoDrafts(current => ({ ...current, [threadId]: (current[threadId] ?? []).filter(p => !acknowledgedPhotos.includes(p.key)) }));
          if (acknowledgedText !== undefined) setDrafts(current => current[threadId] === acknowledgedText ? { ...current, [threadId]: '' } : current);
          sent.current = null; setPending(false);
        } else if (message.type === 'error') {
          setError(message.message);
          if (message.lockedThreadId) setLockedThreadId(message.lockedThreadId);
          if (message.id === sent.current?.id && (sent.current?.type.startsWith('takeover_') || sent.current?.type === 'switch_thread' && takeoverTarget.current)) setTakeoverError(message.message);
          if (sent.current && message.id === sent.current.id) {
            if (sent.current.type === 'release_thread') rememberSelection(sent.current.threadId, true);
            if (sent.current.type === 'switch_thread' || sent.current.type === 'draft_thread') rememberSelection(activeThread.current, true);
            if (sent.current.type === 'prompt') rememberStart();
            sent.current = null; setPending(false);
          }
        }
      };
      ws.onclose = event => {
        if (disposed) return;
        setConnected(false);
        if (takeoverTarget.current) setTakeoverError('Connection lost during takeover. The outcome is unknown. Check the thread after reconnecting before requesting takeover again; no command will be replayed.');
        setTakeovers({ incoming: [] });
        if (sent.current) {
          setError('Connection lost before acknowledgement. Check history and the active model before retrying; any draft was kept.');
          sent.current = null; setPending(false);
        }
        if (event.code === 1008) {
          // Local access can bootstrap a replacement cookie after a restart.
          // Retry once per successful connection so blocked cookies cannot loop.
          if (event.reason === 'Signed out' || retriedSession.current) {
            setError(event.reason || 'Authentication failed'); lock(); return;
          }
          retriedSession.current = true;
          setSignedIn(false); setCheckingAuth(true); return;
        }
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15000);
      };
      ws.onerror = () => ws.close();
    }
    connect();
    return () => { disposed = true; clearTimeout(retry); socket.current?.close(); attention.clear(); };
  }, [signedIn]);

  async function uploadPhotos(items: DraftPhoto[], retry = false) {
    if (upload.current || pending || !state || state.threadChanging) return;
    const threadId = state.threadId;
    if (!retry && photos.length + items.length > 4) { setError('Attach at most four files or photos per message'); return; }
    if (items.some(p => p.file.size > 20 * 1024 * 1024)) { setError('Files must be at most 20 MB each'); return; }
    if (!retry) setPhotoDrafts(current => ({ ...current, [threadId]: [...(current[threadId] ?? []), ...items] }));
    const controller = new AbortController(); upload.current = controller;
    setUploading(true); setError('');
    const update = (key: string, changes: Partial<DraftPhoto>) => setPhotoDrafts(current => ({ ...current, [threadId]: (current[threadId] ?? []).map(p => p.key === key ? { ...p, ...changes } : p) }));
    try {
      for (const item of items) {
        if (controller.signal.aborted) break;
        update(item.key, { error: undefined });
        try {
          const response = await fetch(item.kind === 'file' ? '/files' : '/photos', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Thread-Id': threadId, 'X-File-Name': encodeURIComponent(item.file.name) }, body: item.file, signal: controller.signal });
          if (!response.ok) {
            const result = await response.json().catch(() => ({}));
            throw new Error(result.error || `Photo upload failed (${response.status})`);
          }
          const result = await response.json();
          update(item.key, { id: result.id, url: result.url, resized: result.resized === true });
        } catch (error) {
          if (!controller.signal.aborted) update(item.key, { error: error instanceof Error ? error.message : 'Photo upload failed' });
        }
      }
    } finally { upload.current = null; setUploading(false); }
  }
  function addPhotos(files: File[]) { void uploadPhotos(files.map(file => ({ key: crypto.randomUUID(), file, kind: /^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || /\.(heic|heif)$/i.test(file.name) ? 'photo' : 'file' }))); }
  const composerAvailable = !!state?.available;
  const composerReadOnly = !state || !!state.threadChanging || pending;
  const canSend = !clientContext.invalidTimezone && connected && composerAvailable && state && !state.busy && !state.backgroundRun &&
    !state.modelChanging && !state.threadChanging && !pending && !uploading && photos.every(p => p.id) && (!!draft.trim() || photos.length > 0);

  // Focus only at chat readiness transitions, never on streaming updates or
  // arbitrary blur: selections and other controls must remain usable.
  const composerReady = signedIn && !checkingAuth && tab === 'chat' && composerAvailable && !state?.threadChanging && !pending;
  useEffect(() => {
    if (!composerReady || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    const input = composer.current;
    const active = document.activeElement;
    if (!input || input.disabled || document.querySelector('dialog[open], [aria-modal="true"], :popover-open') ||
      !window.getSelection()?.isCollapsed) return;
    if (active === document.body || (active?.getAttribute('role') === 'tab' && active.getAttribute('aria-selected') === 'true')) {
      input.focus({ preventScroll: true });
    }
  }, [composerReady, state?.threadId]);

  function command(type: 'prompt' | 'stop' | 'set_model' | 'new_thread' | 'draft_thread' | 'switch_thread' | 'delete_thread' | 'release_thread', model?: ModelChoice, targetId?: string, makePiDefault = false) {
    if (type === 'prompt') inputHistory.reset();
    if (!connected || pending || sent.current || !socket.current || (uploading && type !== 'stop')) return;
    if (mobile && state?.sessionSharingWarning && !sharingAcknowledged.current && ['new_thread', 'switch_thread', 'prompt'].includes(type)) {
      if (!window.confirm(`${state.sessionSharingWarning}\n\nContinue in Nookframe?`)) {
        rememberSelection(state.threadId, state.threadListOnly !== undefined);
        return;
      }
      sharingAcknowledged.current = true;
    }
    reading.show();
    const id = crypto.randomUUID();
    const threadId = state?.threadId ?? '';
    sent.current = { id, type, threadId, text: type === 'prompt' ? draft : undefined, photos: type === 'prompt' ? photos.map(p => p.key) : undefined };
    // Persist intent before dispatch so a lost acknowledgement cannot reopen the thread.
    if (type === 'release_thread') {
      rememberSelection('');
      rememberStart();
    }
    if (type === 'draft_thread' && !threadTitle) setUnsaved(threadId);
    if (type === 'release_thread' || type === 'delete_thread') setUnsaved(current => current === threadId ? undefined : current);
    if (type === 'switch_thread') rememberStart();
    setPending(true); setError('');
    socket.current.send(JSON.stringify({ type, id, threadId, targetId, ...(type === 'prompt' ? { text: draft, photos: photos.filter(p => p.kind !== 'file').map(p => p.id), files: photos.filter(p => p.kind === 'file').map(p => p.id), clientContext: clientContext.context() } : {}), ...(model ? { provider: model.provider, modelId: model.id, ...(makePiDefault ? { makePiDefault } : {}) } : {}) }));
    // A new prompt resumes following; ordinary renders and incoming updates do not.
    if (type === 'prompt') scroll.resume();
  }

  function takeoverCommand(type: string, targetId: string, requestId?: string, decision?: string) {
    if (!connected || pending || sent.current || !socket.current) return;
    const id = crypto.randomUUID();
    sent.current = { id, type, threadId: state?.threadId ?? '', decision };
    takeoverTarget.current = targetId;
    setTakeoverError('');
    setPending(true); setError('');
    socket.current.send(JSON.stringify({ type, id, targetId, requestId, decision }));
  }

  useEffect(() => {
    const command = sent.current;
    if (!pending || !command?.type.startsWith('takeover_')) return;
    const timeout = setTimeout(() => {
      if (sent.current?.id !== command.id) return;
      setTakeoverError('Takeover acknowledgement timed out. The outcome is unknown. Reconnect and check the thread before retrying; no command will be replayed.');
      socket.current?.close();
    }, 15_000);
    return () => clearTimeout(timeout);
  }, [pending]);

  useEffect(() => {
    const request = takeovers.outgoing;
    if (!request || request.status !== 'released' || takeovers.problem || takeoverError || !connected || pending || openedTakeovers.current.has(request.id)) return;
    openedTakeovers.current.add(request.id);
    takeoverCommand('takeover_open', request.threadId, request.id);
  }, [takeovers.outgoing, takeovers.problem, takeoverError, connected, pending]);

  useEffect(() => {
    if (!attentionTarget || !connected || pending || uploading || !state || state.threadChanging) return;
    setAttentionTarget(undefined);
    if (!state.threads.some(thread => thread.id === attentionTarget)) {
      setError('That conversation is no longer available.');
    } else if (state.threadId !== attentionTarget) command('switch_thread', undefined, attentionTarget);
  }, [attentionTarget, connected, pending, uploading, state]);

  useEffect(() => {
    if (!signedIn || checkingAuth) return;
    const openDestination = () => {
      if (location.hash === '#terminal') { setTerminalOpened(true); setTab('terminal'); return; }
      const id = /^#command-run=([a-f0-9-]{36})$/.exec(location.hash)?.[1];
      if (id) { setCommandPreview(id); setTab('preview'); }
    };
    openDestination();
    window.addEventListener('hashchange', openDestination);
    return () => window.removeEventListener('hashchange', openDestination);
  }, [signedIn, checkingAuth]);

  useEffect(() => {
    if (!signedIn) return;
    function navigate() {
      if (location.hash && !location.hash.startsWith('#thread=')) return;
      historyTarget.current = initialThread();
      setHistoryChange(value => value + 1);
      setTab('chat');
      document.getElementById('chat-controls')?.hidePopover();
    }
    window.addEventListener('popstate', navigate);
    return () => window.removeEventListener('popstate', navigate);
  }, [signedIn]);

  useEffect(() => {
    const target = historyTarget.current;
    if (target === null || !state || !connected || pending || uploading || state.threadChanging) return;
    historyTarget.current = null;
    if (state.threadListOnly === undefined) return;
    if (state.threadId === target) { rememberSelection(target, true); return; }
    if (target) command('switch_thread', undefined, target);
    else command('draft_thread');
  }, [historyChange, state, connected, pending, uploading]);

  // Legacy single-workspace servers have no thread-list destination.
  const mobileConversation = mobile && state?.threadListOnly === false;
  const controlsLabel = mobileConversation ? 'Conversation options' : 'Thread & model';
  const backToThreads = state?.threadId && (!mobile || mobileConversation) && <button type="button" className="secondary back-threads" aria-label="Back to threads" disabled={!connected || pending || uploading || state.threadChanging} onClick={() => history.state?.nookframeThread ? history.back() : command('draft_thread')}>{mobile ? '←' : '← Threads'}</button>;
  const threadButton = <button type="button" className="secondary conversation-options" popoverTarget="chat-controls" aria-label={controlsLabel} title={controlsLabel}>⋮</button>;
  const contextBar = <div className="conversation-context" title={state?.model}>{!mobile && backToThreads}<span className="conversation-title">{threadTitle || (state?.threadId ? 'New thread (unsaved)' : 'Chat')}</span><span>{state?.model.split('/').at(-1)}</span>{!mobile && threadButton}
    <button type="button" className="secondary tool-visibility" onClick={() => {
      scroll.preserveMessage();
      setHideTools(!hideTools);
      try { localStorage.setItem('nookframe.hideTools', String(!hideTools)); } catch { /* Session only. */ }
      if (mobile) document.getElementById('chat-controls')?.hidePopover();
    }}>{hideTools ? 'Show tool calls' : 'Hide tool calls'}</button>
    {state && <button type="button" aria-expanded={usageThread === state.threadId} onClick={() => {
    setUsageThread(usageThread === state.threadId ? undefined : state.threadId);
    if (mobile) { setTab('chat'); document.getElementById('chat-controls')?.hidePopover(); }
  }}>Usage{state.contextUsage && ` · ${state.contextUsage.percent?.toFixed(1) ?? '?'}% context`}</button>}</div>;

  return <div className={`app${reading.hidden ? ' mobile-reading' : ''}`}>
    <header><h1><span>Nookframe</span></h1>
      {signedIn && mobile && tab === 'chat' && backToThreads}
      {signedIn && mobile && <select ref={viewPicker} className="view-picker" aria-label="Workspace view" value={tab} onChange={event => {
        const view = event.target.value as typeof tab;
        if (view === 'chat') clearJobDestination();
        if (view === 'terminal') setTerminalOpened(true);
        setTab(view);
      }}><option value="chat">Chat</option><option value="terminal">Terminal</option><option value="preview">Preview</option><option value="settings">Settings</option></select>}
      {signedIn && !mobile && <nav className="tabs" role="tablist" aria-label="Workspace views">
        <button type="button" role="tab" aria-selected={tab === 'chat'} {...viewShortcut} onClick={() => { clearJobDestination(); setTab('chat'); }}>Chat</button>
        <button ref={terminalTab} type="button" role="tab" aria-selected={tab === 'terminal'} {...viewShortcut} onClick={() => { setTerminalOpened(true); setTab('terminal'); }}>Terminal</button>
        <button ref={previewTab} id="html-preview-tab" type="button" role="tab" aria-selected={tab === 'preview'} aria-controls="html-preview-pane" onClick={() => setTab('preview')}>Preview</button>
        <button type="button" role="tab" aria-selected={tab === 'settings'} aria-controls="settings-pane" onClick={() => setTab('settings')}>Settings</button>
      </nav>}
      {signedIn && mobile && <AgentPresence mobile threadId={state?.threadId} runStatus={connected ? runStatus : ''} />}
      {(!mobile || !connected || !runStatus) && <span role="status" className={connected ? `badge online${mobile ? ' visually-hidden' : ''}` : 'badge'}>{connected ? runStatus || 'Ready' : signedIn ? 'Connecting…' : 'Locked'}</span>}
      {signedIn && mobile && tab === 'chat' && state && !home && threadButton}
    </header>
    {checkingAuth ? <main className="login"><p>Checking sign-in…</p>{error && <p role="status">{error}</p>}</main> : !signedIn ? <main className="login"><h2>Open your workspace</h2><p>This grants access to a shell and all files inside your container.</p><form onSubmit={event => { event.preventDefault(); void authenticate('login'); }}><label htmlFor="token">Access token</label><input id="token" type="password" autoComplete="current-password" value={token} onChange={e => setToken(e.target.value)} required /><button disabled={authPending}>Connect</button></form><small>Stay signed in on this browser for 30 days, including after redeployments. Use only trusted devices; cookies are required. The access token is not saved in browser storage.</small>{error && <p role="alert">{error}</p>}</main> : <>
      <main id="settings-pane" className="settings-pane" hidden={tab !== 'settings'} aria-label="Settings">
      <section aria-label="Agent notifications" className="notification-settings">
        <div className="notification-setting-row">
          <span>Notifications</span>
          <button type="button" className="notification-toggle" disabled={!attention.available} aria-label={attention.enabled ? 'Disable notifications' : 'Enable notifications'} aria-pressed={attention.enabled} onClick={() => void attention.toggle()}>{attention.enabled ? 'On' : 'Off'}</button>
        </div>
        <div className="notification-setting-row">
          <span id="notification-summary-label">Show response summary</span>
          <button type="button" className="notification-toggle" aria-labelledby="notification-summary-label" aria-describedby="notification-summary-privacy" aria-pressed={attention.summaries} onClick={() => void attention.toggleSummaries()}>{attention.summaries ? 'On' : 'Off'}</button>
        </div>
        <p id="notification-summary-privacy" className="notification-help">May reveal conversation content on your lock screen.</p>
        {attention.available ? <details className="notification-help"><summary>About delivery</summary><p>Keep the conversation open in a connected tab in this browser for run notifications. Scheduled jobs can still notify with all tabs closed. Delivery requires internet and browser background access. If push is unavailable, keep this page open and connected.</p></details> : <p className="notification-help">Browser notifications are unavailable here.</p>}
        {attention.status && <p role="status">{attention.status}</p>}
      </section>
      {clientContext.settings}
      <BuildInfo />
      <button type="button" className="secondary sign-out" disabled={authPending} onClick={() => void authenticate('logout')}>Sign out</button>
      </main>
      {!home && <section id="chat-controls" popover="auto" aria-label={controlsLabel} className="chat-controls">
      <div className="controls-heading"><h2>{controlsLabel}</h2><button type="button" className="secondary" aria-label="Close controls" popoverTarget="chat-controls" popoverTargetAction="hide">×</button></div>
      {mobile && contextBar}
      {state && <section className={mobileConversation ? 'conversation-actions' : 'thread-picker'}>
        {!mobileConversation && <><ThreadSearch threads={state.threads} disabled={!connected || pending || uploading || state.threadChanging} select={id => command('switch_thread', undefined, id)} />
        <ThreadSelect threads={state.threads} selected={state.threadId} unread={unread}
          disabled={!connected || pending || uploading || state.threadChanging} select={id => command('switch_thread', undefined, id)} />
        <button type="button" disabled={!connected || pending || uploading} onClick={() => command('new_thread')}>New thread</button></>}
        <button type="button" disabled={!connected || pending || uploading || !state.available || !state.threadId || state.busy || !!state.backgroundRun || state.modelChanging || state.threadChanging} onClick={() => {
          const title = state.threads.find(thread => thread.id === state.threadId)?.title || 'this thread';
          if (window.confirm(`Permanently delete “${title}”? This removes its saved conversation, not shared workspace files. This cannot be undone.`)) command('delete_thread', undefined, state.threadId);
        }}>Delete thread</button>
        <button type="button" disabled={!connected || pending || renaming || !state.available || !threadTitle || state.busy || !!state.backgroundRun || state.modelChanging || state.threadChanging} onClick={() => void renameThread(state.threadId, threadTitle!)}>{renaming ? 'Renaming…' : 'Rename thread'}</button>
        <button type="button" disabled={!connected || pending || uploading || !state.available || !state.threadId || state.busy || !!state.backgroundRun || state.modelChanging || state.threadChanging} onClick={() => command('release_thread')} title="Stops this idle agent so another slot can open the conversation. Saved messages are kept.">{pending && sent.current?.type === 'release_thread' ? 'Releasing…' : 'Release thread'}</button>
        {!mobileConversation && <small>{state.threadChanging ? 'Switching…' : 'Selected in this tab only · other threads keep running · same files'}</small>}
      </section>}
      {state && <section className="model-picker"><label htmlFor="model">Model</label><ModelPicker key={`${state.threadId}:${state.model}`} model={state.model} models={state.models} native={!!state.piOwnsDefault} disabled={!connected || !composerAvailable || state.busy || !!state.backgroundRun || state.modelChanging || state.threadChanging || pending || uploading || state.modelSource === 'environment'} apply={(model, makeDefault) => command('set_model', model, undefined, makeDefault)} /><small>{state.modelChanging ? 'Switching…' : state.modelSource === 'environment' ? 'Locked by environment override' : state.piOwnsDefault ? 'Apply changes only this chat unless you also set the Pi default' : state.modelSource === 'saved' ? 'Saved for this thread · choosing a model also sets the new-chat default' : 'Pi default · choosing a model saves it for this chat and future new chats'}</small></section>}
      {state?.sessionSharingWarning && <details><summary>Shared session info</summary><p>{state.sessionSharingWarning}</p></details>}
      <p className="controls-note">One workspace · last 200 messages in this thread</p>
      </section>}
      {state?.movedTo && <div className="takeover-moved" role="status">Thread moved to slot {state.movedTo.slot}. {state.movedTo.url && <a href={state.movedTo.url}>Open on slot {state.movedTo.slot}</a>}</div>}
      <TakeoverPanel error={takeoverError || takeovers.problem} pendingAction={pending ? sent.current?.type : undefined}
        checkTarget={takeoverTarget.current ?? takeovers.outgoing?.threadId ?? lockedThreadId}
        check={id => { takeoverTarget.current = id; setTakeoverError(''); setTakeovers(current => ({ incoming: current.incoming })); command('switch_thread', undefined, id); }}
        incoming={takeovers.incoming} outgoing={takeovers.outgoing} lockedThreadId={lockedThreadId} connected={connected} pending={pending} selected={state?.threadId} chat={tab === 'chat'} threads={state?.threads ?? []}
        request={id => takeoverCommand('takeover_request', id)}
        decide={(r, decision) => takeoverCommand('takeover_decide', r.threadId, r.id, decision)}
        open={r => takeoverCommand('takeover_open', r.threadId, r.id)}
        inspect={id => { setTab('chat'); setAttentionTarget(id); }} notify={attention.notifyTakeover} />
      <section className="chat-pane" hidden={tab !== 'chat'}>
      {!state ? <p className="notice" role="status">{error || (activeThread.current ? 'Opening thread…' : 'Loading threads…')}</p> : home ? <main key="thread-home" className="thread-home">
        <div className="controls-heading"><h2>Threads</h2>
          <button type="button" disabled={!connected || pending} onClick={() => command('new_thread')}>New thread</button>
        </div>
        {!connected ? <p role="status">Reconnecting…</p> : pending && <p role="status">{sent.current?.type === 'new_thread' ? 'Starting a new thread…' : 'Opening thread…'}</p>}
        {state.sessionSharingWarning && <p className="notice">{state.sessionSharingWarning}</p>}
        {state.notice && <p className="notice">{state.notice}</p>}
        {error && <p role="alert" className="error">{error}</p>}
        {unsaved && !state.threads.some(t => t.id === unsaved) && <button className="secondary" disabled={!connected || pending} onClick={() => command('switch_thread', undefined, unsaved)}>Resume unsaved thread</button>}
        <ThreadSearch showRecent lastViewed={lastViewed} threads={state.threads} unread={unread} disabled={!connected || pending} select={id => command('switch_thread', undefined, id)} />
      </main> : <>
      {!mobile && contextBar}
      {state && usageThread === state.threadId && <section className="token-usage" aria-label="Usage details"><OpenAIQuotaPanel key={state.threadId} /><div>Context window: {state.contextUsage ? `${state.contextUsage.tokens?.toLocaleString() ?? 'Unknown'} / ${state.contextUsage.contextWindow.toLocaleString()} tokens` : 'Not reported'}</div>{state.usage ? <table><caption>Token usage · {state.usage.calls} model {state.usage.calls === 1 ? 'call' : 'calls'}</caption><thead><tr><th>Metric</th><th>Conversation</th><th>Last call</th></tr></thead><tbody>
        <tr><th>Input tokens cached</th><td>{cachedShare(state.usage.total)}</td><td>{cachedShare(state.usage.last)}</td></tr>
        {([['input', 'Fresh input'], ['cacheRead', 'Cache reads'], ['cacheWrite', 'Cache writes'], ['output', 'Output']] as const).map(([key, label]) => {
          const format = (counts: TokenCounts) => counts[key]?.toLocaleString() ?? 'Not reported';
          return <tr key={key}><th>{label}</th><td>{format(state.usage!.total)}</td><td>{format(state.usage!.last)}</td></tr>;
        })}</tbody></table> : 'No model calls recorded yet.'}</section>}
      {!mobile && <AgentPresence threadId={state?.threadId} />}
      {reading.hidden && <button type="button" className="reading-controls" onClick={reading.reveal} aria-label="Show chat controls">Show controls</button>}
      <main key="transcript" className="transcript" ref={scroll.transcript} onScroll={scroll.onScroll} {...reading.gestures}>
        <div ref={scroll.content}>
        {!state?.messages.length && <div className="empty"><h2>What shall we work on?</h2>
          {!!state?.promptExamples?.length && <div className="prompt-examples" aria-label="Prompt examples">{state.promptExamples.map((example, index) =>
            <button key={index} type="button" className="secondary" disabled={!connected || !composerAvailable || state.busy || state.threadChanging || pending || uploading || !!draft.trim() || photos.length > 0} onClick={() => {
              inputHistory.reset();
              setDrafts(current => ({ ...current, [state.threadId]: example }));
              composer.current?.focus();
            }}>{example}</button>
          )}</div>}
        </div>}
        {state?.messages.map(message => {
          const tool = message.tool;
          if (hideTools && (tool || message.role === 'toolResult' || message.role === 'tool')) return null;
          if (tool) return <ToolCard key={`${state.threadId}:${tool.id}`} tool={tool} />;
          return <article key={message.id} className={`message ${message.role}`}>{message.role !== 'assistant' && <label>{message.role === 'toolResult' ? 'Tool result' : message.role}</label>}{message.role === 'toolResult' ? <details><summary>Output</summary><pre>{message.text}</pre></details> : message.role === 'assistant' ? <MessageContent key={state.threadId} text={message.text} openPreview={openPreview} /> : <UserMessageContent text={message.text} openPreview={openPreview} />}<PhotoPreviews photos={message.photos} /><ResponseImages images={message.images} />{!hideTools && message.details && <details><summary>Tool calls</summary><pre>{message.details}</pre></details>}{message.error && <p className="error">{message.error}</p>}</article>;
        })}
        {state?.liveText && <article className="message assistant"><MessageContent key={state.threadId} text={state.liveText} streaming /></article>}
        </div>
      </main>
      <footer onFocusCapture={event => setComposerFocused((event.target as HTMLElement).matches('textarea, input, select, [contenteditable="true"]'))} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setComposerFocused(false); }} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { e.preventDefault(); addPhotos(Array.from(e.dataTransfer.files)); }}>{!connected && <p role="status" className="notice">Disconnected — reconnecting; tasks continue</p>}{!mobile && state?.sessionSharingWarning && <p role="status" className="notice">{state.sessionSharingWarning}</p>}{state?.notice && <p role="status" className="notice">{state.notice}</p>}{error && <p role="alert" className="error">{error}</p>}<form onSubmit={e => { e.preventDefault(); if (canSend) command('prompt'); }}><PhotoPicker key={state?.threadId ?? ''} photos={photos} disabled={tab !== 'chat' || !connected || !composerAvailable || !!state?.threadChanging || pending} uploading={uploading} add={addPhotos} remove={key => setPhotoDrafts(current => ({ ...current, [state?.threadId ?? '']: photos.filter(p => p.key !== key) }))} retry={() => void uploadPhotos(photos.filter(p => !p.id), true)} /><textarea onPaste={e => { const files = Array.from(e.clipboardData.files); if (files.length && composerAvailable && !composerReadOnly) { e.preventDefault(); addPhotos(files); } }} ref={composer} onKeyDown={e => {
        if (composerReadOnly) return;
        inputHistory.onKeyDown(e);
        // Keep mobile Enter and IME confirmation native (229 covers Safari IME).
        if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches ||
          e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey ||
          e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        e.preventDefault();
        if (!e.repeat && canSend) e.currentTarget.form?.requestSubmit();
      }} aria-label="Message" aria-keyshortcuts="Control+Enter Meta+Enter" title="Focus message: Ctrl+Enter / ⌘+Enter" placeholder="Message pi…" value={draft} maxLength={32000} onChange={e => { inputHistory.reset(); setDrafts(current => ({ ...current, [state?.threadId ?? '']: e.target.value })); }} readOnly={composerReadOnly} rows={1} /><div className="actions">{(state?.busy || state?.backgroundRun) ? <button key="stop" type="button" disabled={!connected || pending || state?.backgroundRun?.stopping} onClick={() => command('stop')}>{state?.backgroundRun?.stopping ? 'Stopping…' : 'Stop'}</button> : <button key="send" type="submit" aria-label="Send" disabled={!canSend}>{mobile ? '↑' : 'Send'}</button>}</div></form></footer>
      </>}
      </section>
      {terminalOpened && <Suspense fallback={<p hidden={tab !== 'terminal'}>Opening terminal…</p>}><TerminalPane visible={tab === 'terminal'} /></Suspense>}
      {commandPreview && tab === 'preview' && <CommandPreview key={commandPreview} runId={commandPreview} close={clearJobDestination} />}
      <HtmlPreviewPane artifacts={htmlArtifacts} selected={selectedPreview} select={openPreview} visible={tab === 'preview' && !commandPreview} />
    </>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App />);
