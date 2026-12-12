import { randomBytes } from 'node:crypto';
import { existingPiRuntime, verifyExistingPiRpc } from './existing-pi.js';
import { validateLocalAccess } from './local-access.js';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfirmedRpcClient, backgroundArgs } from './jobs/agent.js';
import { JobStore, activeRun } from './jobs/store.js';
import { externalRuns, listenSelfRuns } from './jobs/external-http.js';
import { JobRunner } from './jobs/runner.js';
import { CommandStore } from './jobs/command-store.js';
import { CommandRunner } from './jobs/command-runner.js';
import { Workspace } from './workspace.js';
import { Workspaces } from './workspaces.js';
import { createApp } from './http.js';
import { resolveModelSelection } from './models.js';
import { ModelOperations, newThreadModel, selectThreadModel } from './model-operations.js';
import { TerminalSession, terminalSocketPath } from './terminal.js';
import { ThreadStore } from './threads.js';
import { mailRuntime } from '../mail/runtime.js';
import { ZohoMail } from '../mail/zoho.js';
import { contactsRuntime } from '../contacts/runtime.js';
import { calendarRuntime } from '../calendar/runtime.js';
import { allowedBrowserOrigins } from './origins.js';
import { piExtensionArgs } from './pi-extensions.js';
import { parsePromptExamples } from './prompt-examples.js';
import { clientContextCommand } from './client-context-extension.js';
import { PresenceStore } from './agent-presence.js';
import { explainModel } from './operations.js';
import { createOpenAIQuotaReader } from './openai-quota.js';

const extensionArgs = piExtensionArgs(process.env.NOOKFRAME_PI_EXTENSIONS);
const promptExamples = parsePromptExamples(process.env.NOOKFRAME_PROMPT_EXAMPLES);
const root = process.cwd();
const workspaceDir = resolve(process.env.WORKSPACE_DIR ?? join(root, '.local/workspace'));
const existingPi = process.env.NOOKFRAME_PI_MODE === 'existing' ? existingPiRuntime(process.env) : undefined;
const agentDir = existingPi?.agentDir ?? resolve(process.env.PI_CODING_AGENT_DIR ?? join(root, '.local/agent'));
if (existingPi) console.warn('Existing-Pi PoC: never open a chat in terminal Pi while Nookframe owns it. Stop Nookframe before resuming in Pi; closing the browser does not stop agents.');
const stateDir = resolve(process.env.STATE_DIR ?? join(root, '.local/state'));
const port = Number(process.env.PORT ?? 3000);
const publicOrigin = process.env.PUBLIC_ORIGIN ?? `http://localhost:${port}`;
const allowedOrigins = [...allowedBrowserOrigins(publicOrigin, process.env.ALLOWED_ORIGINS?.split(','))];
const { store: mailStore, oauth: mailOAuth } = mailRuntime();
const calendar = calendarRuntime();
const localAccess = process.env.NOOKFRAME_LOCAL_ACCESS === '1';
const host = process.env.HOST ?? '127.0.0.1';
if (localAccess) validateLocalAccess(host, publicOrigin, allowedOrigins);
const tokenFile = process.env.ACCESS_TOKEN_FILE;
if (!localAccess && !tokenFile) throw new Error('Set ACCESS_TOKEN_FILE to a file containing a random token (at least 32 characters)');
const token = localAccess ? randomBytes(32).toString('hex') : (await readFile(tokenFile!, 'utf8')).trim();
if (token.length < 32) throw new Error('Access token must be at least 32 characters');
for (const dir of [workspaceDir, agentDir, stateDir]) await mkdir(dir, { recursive: true, mode: 0o700 });
// Validate the default configuration now; agents are opened lazily under a session lock.
resolveModelSelection(stateDir, agentDir, process.env);
// The published CLI lives beside the exported bundled RPC entry, not dist/cli.js.
const cliPath = existingPi?.cliPath ?? join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'))), 'cli.js');
const threads = new ThreadStore(existingPi ? join(stateDir, 'pi-ui') : join(agentDir, 'workspace-sessions'), workspaceDir, stateDir,
  existingPi ? { root: existingPi.sessionRoot, flat: existingPi.flatSessions } : undefined);
// The shared agent directory is the existing single-owner trust boundary, not
// the per-slot state directory. Never share this registry across tenants.
const presenceDir = process.env.NOOKFRAME_AGENT_PRESENCE === '0' ? '' : join(existingPi ? stateDir : agentDir, 'agent-presence');
const presence = presenceDir ? new PresenceStore(presenceDir) : undefined;
const initialThread = await threads.initial();
const jobStore = new JobStore(resolve(process.env.NOOKFRAME_JOBS_DIR ?? join(stateDir, 'jobs')));
// Each maintenance job owns its markers, not the shared directory.
const restartMarker = (existingPi || process.env.NOOKFRAME_NATIVE_SERVICE === '1') && process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, 'nookframe-restart', String(process.pid)) : undefined;
const draining = () => !!restartMarker && existsSync(restartMarker);
const draftModel = () => newThreadModel(stateDir, agentDir, process.env, !!existingPi);
const workspace = new Workspaces(threads, threads.id(initialThread), (file, threadStateDir, background, newlyCreated, chatAccess) => {
  // Only trusted same-user socket submissions launch with the interactive profile.
  const restricted = background && !chatAccess;
  // Native Pi restores each session's model and project defaults itself. Do not
  // replace them with Nookframe's global profile fallback on every resume.
  const selection = existingPi ? { source: 'pi' as const } : selectThreadModel(stateDir, threadStateDir, agentDir, process.env, newlyCreated);
  const client = new ConfirmedRpcClient({
    cliPath: background && (restricted || !existingPi) ? fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './jobs/pi-worker.ts' : './jobs/pi-worker.js', import.meta.url)) : cliPath, cwd: threads.workingDirectory(file),
    env: { ...(existingPi && !restricted ? { NOOKFRAME_PI_EXECUTABLE: existingPi.executable, ...(chatAccess ? { NOOKFRAME_PI_GUARD_PARENT: String(process.pid) } : {}) } : {}), NOOKFRAME_TMUX_SOCKET: terminalSocketPath(stateDir), NOOKFRAME_PRESENCE_DIR: restricted ? '' : presenceDir, NOOKFRAME_PRESENCE_THREAD_ID: threads.id(file), NOOKFRAME_JOBS_DIR: jobStore.directory, NOOKFRAME_IMAGE_STATE_DIR: stateDir, NOOKFRAME_IMAGE_THREAD_ID: threads.id(file), PI_CODING_AGENT_DIR: agentDir, PI_TELEMETRY: '0', MAIL_DIR: mailStore.root, CALENDAR_DIR: calendar.store.root, GOOGLE_DIR: calendar.store.google?.root ?? '', PUBLIC_ORIGIN: publicOrigin },
    provider: selection.model?.provider,
    model: selection.model?.id,
    args: ['--session', file, '--session-dir', threads.sessionDirectory(file), ...(restricted ? backgroundArgs : [...extensionArgs, '--extension', fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './agent-presence-extension.ts' : './agent-presence-extension.js', import.meta.url)), '--extension', fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './client-context-extension.ts' : './client-context-extension.js', import.meta.url)), ...(existingPi ? [] : ['--no-approve']), '--skill', join(root, 'skills/mail/SKILL.md'), '--skill', join(root, 'skills/calendar/SKILL.md'), '--skill', join(root, 'skills/images/SKILL.md'), '--skill', join(root, 'skills/files/SKILL.md'), '--skill', join(root, 'skills/jobs/SKILL.md'), ...((process.platform === 'linux' && process.env.NOOKFRAME_NATIVE_SERVICE === '1' || process.platform === 'linux' && existingPi) ? ['--skill', join(root, 'skills/systemd-timer/SKILL.md')] : []), '--skill', join(root, 'skills/operations/SKILL.md')])],
  });
  const controller = new Workspace(client, threadStateDir, selection, threads, true, background ? undefined : async context => {
    const disposition = await client.prompt(`/${clientContextCommand} ${JSON.stringify(context ?? null)}`);
    if (disposition !== 'handled') throw new Error('Client context command was not handled');
  }, draining);
  return { workspace: controller, start: async () => {
    await client.start();
    if (existingPi) await verifyExistingPiRpc(client, file);
    if (!restricted && !(await client.getCommands()).some(command => command.name === clientContextCommand && command.source === 'extension')) {
      throw new Error('Client context extension unavailable');
    }
  } };
}, 4, 5 * 60_000, async id => {
  if ((await jobStore.runs()).some(run => run.threadId === id && activeRun(run))) throw new Error('Background run is owned by its runner or termination is uncertain. Open it on the owning slot; do not start another writer.');
}, draftModel, !!existingPi);
await workspace.initialize();
const jobRunner = process.env.NOOKFRAME_JOBS_SLOT && process.env.NOOKFRAME_JOBS_SLOT === process.env.NOOKFRAME_SLOT ? new JobRunner(jobStore, workspace, threadId => app.notifyJob(threadId)) : undefined;
const commandStore = process.env.NOOKFRAME_COMMAND_JOBS === '1' ? new CommandStore(resolve(process.env.NOOKFRAME_COMMAND_JOBS_DIR ?? join(stateDir, 'command-jobs'))) : undefined;
const commandRunner = commandStore && new CommandRunner(commandStore, workspaceDir, draining, run => app.notifyCommand(run));
const modelOperations = new ModelOperations(stateDir, agentDir, process.env, id => workspace.operationWorkspace(id), !!existingPi);
const runTokenPath = process.env.NOOKFRAME_AGENT_RUN_TOKEN_FILE;
const runToken = jobRunner && runTokenPath ? (await readFile(runTokenPath, 'utf8')).trim() : undefined;
if (runToken !== undefined && runToken === token) throw new Error('Agent runs require a separate token');
const app = createApp(workspace, {
  externalRuns: runToken === undefined ? undefined : externalRuns(jobStore, runToken, draining),
  modelOperations, commandStore, restartProbe: () => draining() ? { pid: process.pid, status: commandRunner?.busy ? 'busy' : workspace.restartStatus() } : undefined,
  token, localAccess, origin: publicOrigin, allowedOrigins, promptExamples, presence,
  openAIQuota: createOpenAIQuotaReader(agentDir),
  operations: {
    status: () => ({ schemaVersion: 1, slot: process.env.NOOKFRAME_SLOT ?? null, uptimeSeconds: Math.floor(process.uptime()),
      capabilities: { inspection: true, mutations: true, modelPlans: true, presence: !!presence, jobRunner: !!jobRunner, commandJobs: !!commandRunner } }),
    config: () => ({ model: { ...explainModel(existingPi ? { source: 'pi' } : resolveModelSelection(stateDir, agentDir, process.env)), scope: 'legacy-thread-fallback' }, newThreads: modelOperations.defaults() }),
    sessions: () => workspace.operationSessions(),
  },
  mail: mailOAuth, zoho: new ZohoMail(join(mailStore.root, 'zoho'), publicOrigin), calendar: calendar.oauth, contacts: contactsRuntime(),
  webDir: resolve(root, 'dist/web'), stateDir,
  terminal: new TerminalSession(workspaceDir, {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    NOOKFRAME_JOBS_DIR: jobStore.directory, NOOKFRAME_IMAGE_STATE_DIR: stateDir, NOOKFRAME_IMAGE_THREAD_ID: '', PI_CODING_AGENT_DIR: agentDir, MAIL_DIR: mailStore.root, CALENDAR_DIR: calendar.store.root, GOOGLE_DIR: calendar.store.google?.root ?? '', PUBLIC_ORIGIN: publicOrigin,
    PATH: `${join(root, 'node_modules/.bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
  }, stateDir),
});
await jobRunner?.start();
const closeSelfRuns = jobRunner && process.platform === 'linux' ? await listenSelfRuns(jobStore, draining) : undefined;
await commandRunner?.start();
app.server.listen(port, host, () => {
  if (localAccess) console.warn('Local tokenless access enabled: local users and forwarded connections have shell-equivalent access. Do not proxy or tunnel this listener.');
  console.log(`Pi workspace listening on port ${port}; workspace: ${workspaceDir}`);
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => process.exit(1), 15000);
  try {
    modelOperations.close();
    await Promise.all([app.close(), commandRunner?.close()]);
    commandStore?.close();
    await closeSelfRuns?.(); await jobRunner?.close(); await workspace.close();
  }
  finally { clearTimeout(deadline); process.exit(0); }
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
