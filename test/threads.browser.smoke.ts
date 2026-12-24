import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { chromium, type Page } from 'playwright';
import { RpcClient, SessionManager } from '@earendil-works/pi-coding-agent';
import { ThreadStore } from '../server/threads.js';
import { Workspace } from '../server/workspace.js';
import { Workspaces } from '../server/workspaces.js';
import { createApp } from '../server/http.js';

test('mobile threads: real RPC histories, tab-local selection, URL reload, per-thread drafts, stale client rejection', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-threads-browser-'));
  const store = new ThreadStore(join(dir, 'sessions'), dir, join(dir, 'state'));
  function seed(id: string, text: string) {
    const manager = SessionManager.create(dir, store.directory, { id });
    manager.appendMessage({ role: 'user', content: text, timestamp: Date.now() });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: `Reply to ${text}${id === 'second' ? ' · searchable rollback details' : ''}` }],
      api: 'openai-completions', provider: 'test', model: 'fixture', stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    return basename(manager.getSessionFile()!);
  }
  const first = seed('workspace', 'First conversation');
  const second = seed('second', 'Second conversation');
  const workspace = new Workspaces(store, first, (file, stateDir) => {
    const client = new RpcClient({
      cliPath: join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'))), 'cli.js'), cwd: dir,
      env: { PI_CODING_AGENT_DIR: join(dir, 'agent'), PI_OFFLINE: '1', PI_TELEMETRY: '0' },
      args: ['--session', file, '--session-dir', store.directory, '--no-extensions', '--no-approve'],
    });
    const controller = new Workspace(client, stateDir, undefined, store, true);
    return { workspace: controller, start: () => client.start() };
  });
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const address = reservation.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`, token = 't'.repeat(64);
  const app = createApp(workspace, { origin, token, webDir: resolve('dist/web') });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined, headless: true });
  try {
    await workspace.initialize();
    app.server.listen(port, '127.0.0.1'); await once(app.server, 'listening');
    const context = await browser.newContext({ viewport: { width: 1024, height: 844 } });
    context.setDefaultTimeout(10000);
    const a = await context.newPage(), b = await context.newPage();
    const errors: string[] = [];
    for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));
    async function login(page: Page) {
      await page.goto(`${origin}/#thread=${encodeURIComponent(first)}`);
      await page.getByLabel('Access token').or(page.getByRole('button', { name: 'Thread & model', exact: true })).first().waitFor();
      if (await page.getByLabel('Access token').isVisible()) {
        await page.getByLabel('Access token').fill(token);
        await page.getByRole('button', { name: 'Connect', exact: true }).click();
      }
      await page.getByLabel('Thread', { exact: true }).waitFor({ state: 'attached' });
    }
    async function selected(page: Page, id: string) {
      await page.waitForFunction(id => (document.querySelector('#thread') as HTMLSelectElement)?.value === id, id);
    }
    await login(a); await login(b); await selected(a, first);
    assert.equal(await a.getByRole('button', { name: 'Back to threads' }).innerText(), '← Threads');
    assert.equal(await a.getByRole('button', { name: 'Thread & model' }).innerText(), '⋮');
    await a.getByText('Reply to First conversation', { exact: true }).waitFor();
    await a.goBack();
    await a.getByRole('list', { name: 'Recent threads' }).waitFor();
    await a.goForward();
    await selected(a, first);
    await a.getByLabel('Message', { exact: true }).fill('Draft for first');
    await b.getByRole('button', { name: 'Thread & model', exact: true }).click();
    await b.getByLabel('Search threads', { exact: true }).fill('rollback');
    const results = b.getByRole('list', { name: 'Thread search results' });
    await results.getByText(/searchable rollback details/).waitFor();
    assert.equal(await results.getByRole('button').count(), 1);
    await results.getByRole('button').click();
    await selected(b, second);
    await b.waitForFunction(() => document.title === 'Second conversation · Nookframe');
    assert.equal(await a.title(), 'First conversation · Nookframe');
    assert.equal(await b.getByLabel('Search threads', { exact: true }).inputValue(), '');
    await selected(a, first);
    await b.getByRole('button', { name: 'Close controls', exact: true }).click();
    await b.getByText('Reply to Second conversation · searchable rollback details', { exact: true }).waitFor();
    assert.equal(await a.getByLabel('Message', { exact: true }).inputValue(), 'Draft for first');
    await b.getByLabel('Message', { exact: true }).fill('Draft for second');
    await a.getByRole('button', { name: 'Thread & model', exact: true }).click();
    await a.getByLabel('Thread', { exact: true }).selectOption(second);
    await selected(a, second);
    a.once('dialog', dialog => void dialog.accept('Renamed review'));
    await a.getByRole('button', { name: 'Rename thread', exact: true }).click();
    for (const page of [a, b]) await page.waitForFunction(() => document.title === 'Renamed review · Nookframe');
    assert.equal((await store.list()).find(t => t.id === second)?.title, 'Renamed review');
    assert.equal(await a.getByLabel('Message', { exact: true }).inputValue(), '');
    await a.getByLabel('Thread', { exact: true }).selectOption(first);
    await selected(a, first);
    assert.equal(await a.getByLabel('Message', { exact: true }).inputValue(), 'Draft for first');
    await a.getByRole('button', { name: 'New thread', exact: true }).click();
    await a.getByRole('button', { name: 'Close controls', exact: true }).click();
    await a.waitForFunction(first => (document.querySelector('#thread') as HTMLSelectElement)?.value !== first, first);
    const empty = await a.getByLabel('Thread', { exact: true }).inputValue();
    await selected(b, second);
    assert.equal(await b.getByLabel('Message', { exact: true }).inputValue(), 'Draft for second');
    assert.equal(await a.locator('article.message').count(), 0);
    assert.equal(await a.getByLabel('Message', { exact: true }).inputValue(), '');
    assert.equal(await a.locator('#thread option').count(), 3);
    assert.ok(empty, 'new chat has a selected agent');
    assert.equal((await store.list()).length, 2, 'draft is not saved history');
    assert.equal(await b.locator('#thread option').count(), 2, 'other tabs do not list the draft');
    assert.equal(new URL(a.url()).hash, `#thread=${encodeURIComponent(empty)}`);
    await a.reload(); await selected(a, empty);
    await selected(b, second);
    const stale = await a.evaluate(({ token, first, empty }) => new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/ws`);
      const timer = setTimeout(() => { ws.close(); reject(new Error('Stale request timeout')); }, 5000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, threadId: empty }));
      ws.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.type === 'snapshot') ws.send(JSON.stringify({ type: 'new_thread', id: 'stale', threadId: first }));
        else if (message.type === 'error') { clearTimeout(timer); ws.close(); resolve(message.message); }
      };
    }), { token, first, empty });
    assert.match(stale, /selected thread changed/);
    await a.getByRole('button', { name: 'Thread & model', exact: true }).click();
    await a.getByLabel('Thread', { exact: true }).selectOption(second);
    await a.getByRole('button', { name: 'Close controls', exact: true }).click();
    await selected(a, second);
    await a.setViewportSize({ width: 360, height: 800 });
    await a.getByRole('button', { name: 'Conversation options' }).waitFor();
    await a.getByText('Reply to Second conversation · searchable rollback details', { exact: true }).waitFor();
    assert.equal(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await mkdir('.local', { recursive: true });
    await a.screenshot({ path: '.local/threads-mobile-smoke.png', fullPage: false });
    const header = a.locator('header');
    assert.equal(await header.getByRole('button', { name: 'Back to threads' }).innerText(), '←');
    const options = header.getByRole('button', { name: 'Conversation options' });
    assert.equal(await options.innerText(), '⋮');
    await options.click();
    assert.equal(await a.locator('#thread, #thread-search').count(), 0);
    assert.equal(await a.getByRole('button', { name: 'New thread', exact: true }).count(), 0);
    await a.getByRole('button', { name: /^Usage/ }).waitFor();
    a.once('dialog', dialog => void dialog.dismiss());
    await a.getByRole('button', { name: 'Delete thread', exact: true }).click();
    assert.equal(new URL(a.url()).hash, `#thread=${encodeURIComponent(second)}`);
    a.once('dialog', dialog => void dialog.accept());
    await a.getByRole('button', { name: 'Delete thread', exact: true }).click();
    for (const page of [a, b]) await page.getByRole('list', { name: 'Recent threads' }).waitFor();
    assert.equal(await a.getByRole('listitem').count(), 1, 'one saved thread');
    assert.equal(await b.locator('article.message').count(), 0);
    assert.equal((await store.list()).some(thread => thread.id === second), false);
    await a.getByRole('button', { name: 'New thread', exact: true }).click();
    await a.waitForFunction(() => location.hash.startsWith('#thread='));
    await a.setViewportSize({ width: 1024, height: 844 });
    await a.getByRole('button', { name: 'Thread & model', exact: true }).click();
    const fresh = await a.getByLabel('Thread', { exact: true }).inputValue();
    // Large catalogs stay bounded without changing the active conversation.
    for (let index = 0; index < 44; index++) seed(`paged-${index}`, `Paged conversation ${index}`);
    await workspace.refreshThreadCatalog();
    const pagination = a.getByRole('navigation', { name: 'Thread pages' });
    await pagination.getByText('Page 1 of 3', { exact: false }).waitFor();
    assert.equal(await pagination.getByRole('button', { name: 'Previous threads' }).isDisabled(), true);
    assert.equal(await a.locator('#thread option').count(), 21, '20 threads plus draft placeholder');
    await pagination.getByRole('button', { name: 'Next threads' }).click();
    await pagination.getByText('Page 2 of 3', { exact: false }).waitFor();
    await selected(a, fresh);
    await pagination.getByRole('button', { name: 'Next threads' }).click();
    await pagination.getByText('Page 3 of 3', { exact: false }).waitFor();
    assert.equal(await pagination.getByRole('button', { name: 'Next threads' }).isDisabled(), true);
    assert.equal(await a.locator('#thread option').count(), 6);
    const lastPageId = await a.locator('#thread option').last().getAttribute('value');
    assert.ok(lastPageId);
    await a.getByLabel('Thread', { exact: true }).selectOption(lastPageId);
    await selected(a, lastPageId);
    await pagination.getByRole('button', { name: 'Previous threads' }).click();
    await pagination.getByText('Page 2 of 3', { exact: false }).waitFor();
    await selected(a, lastPageId);
    assert.equal(await a.locator('#thread option').count(), 21, 'active thread stays available outside its page');
    await workspace.refreshThreadCatalog();
    await pagination.getByText('Page 2 of 3', { exact: false }).waitFor();
    const catalog = await store.list();
    const newest = catalog[0];
    await a.getByLabel('Search threads', { exact: true }).fill(newest.title);
    await a.getByRole('list', { name: 'Thread search results' }).getByRole('button').filter({ hasText: newest.title }).click();
    await selected(a, newest.id);
    await pagination.getByText('Page 1 of 3', { exact: false }).waitFor();
    await pagination.getByRole('button', { name: 'Next threads' }).click();
    await pagination.getByRole('button', { name: 'Next threads' }).click();
    await pagination.getByText('Page 3 of 3', { exact: false }).waitFor();
    for (const thread of catalog.slice(40)) await workspace.deleteThread(thread.id);
    await workspace.refreshThreadCatalog();
    await pagination.getByText('Page 2 of 2', { exact: false }).waitFor();
    await selected(a, newest.id);
    assert.equal(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await a.getByRole('button', { name: 'Close controls' }).click();
    await a.setViewportSize({ width: 360, height: 640 });
    await a.getByRole('button', { name: 'Conversation options' }).waitFor();
    await a.locator('.transcript').evaluate(el => {
      el.firstElementChild!.setAttribute('style', 'min-height: 8000px');
      el.scrollTop = el.scrollHeight;
    });
    await a.waitForFunction(() => document.querySelector('.transcript')!.scrollTop > 4000);
    await a.getByRole('button', { name: 'Back to threads' }).click();
    const home = a.locator('.thread-home');
    await home.waitFor();
    assert.ok(await home.evaluate(el => el.scrollHeight > el.clientHeight));
    assert.equal(await home.evaluate(el => el.scrollTop), 0, 'returning from a long chat shows the newest threads');
    await home.getByRole('button', { name: /Last viewed/ }).filter({ hasText: newest.title }).waitFor();
    await a.goForward();
    await a.getByLabel('Message', { exact: true }).fill('Keep across navigation');
    assert.equal(new URL(a.url()).hash, `#thread=${encodeURIComponent(newest.id)}`);
    await a.goBack();
    await home.waitFor();
    await home.getByRole('button', { name: /Last viewed/ }).click();
    await a.getByRole('button', { name: 'Conversation options' }).waitFor();
    await a.goBack();
    await home.waitFor();
    await a.goForward();
    assert.equal(await a.getByLabel('Message', { exact: true }).inputValue(), 'Keep across navigation');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await app.close(); await workspace.close(); await rm(dir, { recursive: true, force: true }); }
});
