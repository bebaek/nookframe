import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { Workspace, type Agent } from '../server/workspace.js';
import { ThreadStore } from '../server/threads.js';
import { FileStore } from '../server/files.js';
import { createApp } from '../server/http.js';
import { CommandStore } from '../server/jobs/command-store.js';
import { persistSession } from './session-fixture.js';

const report = `<!doctype html><html><head><title>Report</title>
<meta http-equiv="refresh" content="0; url=/preview-test/navigation">
<link rel="stylesheet" href="/preview-test/css">
<style>@import '/preview-test/import'; h1 {color: rgb(10, 20, 30); background-image: url('/preview-test/background')}</style>
</head><body><h1 onclick="document.body.dataset.ran = 'handler'">Quarterly report</h1>
<script>document.body.dataset.ran = 'script'</script>
<img alt="Embedded chart" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
<img src="/preview-test/pixel" srcset="/preview-test/srcset 2x">
<a href="/preview-test/link" ping="/preview-test/ping" target="_top">External link</a>
<form action="/preview-test/form"><button>Send</button></form><iframe src="/preview-test/iframe"></iframe>
</body></html>`;

test('static HTML previews open on demand, stay conversation-scoped and cannot load external resources', { timeout: 45_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nookframe-html-preview-'));
  const cwd = join(dir, 'workspace'); await mkdir(cwd);
  const threads = new ThreadStore(join(dir, 'sessions'), cwd, dir);
  let sessionFile = await threads.initial();
  const history = new Map<string, any[]>();
  let event: (value: any) => void = () => {};
  const files = new FileStore(dir);
  const context = await files.context(threads.id(sessionFile));
  async function publish(name: string, text: string) {
    const path = join(context.directory, name);
    await writeFile(path, text);
    return files.publish(context.thread, path);
  }
  const first = await publish('quarterly.html', report);
  const second = await publish('summary.__draft__.htm', '<h1>Summary</h1>');
  const textFile = await publish('report.txt', report);
  const large = await publish('large.html', ' '.repeat(2 * 1024 * 1024 + 1));
  const previewUrl = (file: { url: string }) => file.url.replace(/\/download$/, '/html-preview');
  const agent = {
    onEvent(fn: typeof event) { event = fn; return () => {}; },
    async getState() { return { sessionFile }; }, async getAvailableModels() { return []; },
    async getEntries() { const messages = history.get(sessionFile) ?? []; return { entries: messages.map((message, i) => ({ type: 'message', id: String(i), parentId: i ? String(i - 1) : null, message })), leafId: messages.length ? String(messages.length - 1) : null }; },
    async switchSession(path: string) { sessionFile = path; return {}; },
    async prompt(text: string) {
      const messages = [{ role: 'user', content: [{ type: 'text', text }] }, { role: 'assistant', content: [{ type: 'text', text: `${first.markdown}\n\n${second.markdown}\n\n${textFile.markdown}\n\n\`\`\`md\n${large.markdown}\n\`\`\`` }] }];
      persistSession(sessionFile, cwd, text);
      history.set(sessionFile, messages);
      for (const message of messages) event({ type: 'message_end', message });
      event({ type: 'agent_settled' });
    },
    async stop() {},
  } as unknown as Agent;
  const workspace = new Workspace(agent, dir, { source: 'pi' }, threads);
  await workspace.initialize();
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const address = reservation.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`, token = 'preview-browser-'.repeat(4);
  const commandStore = new CommandStore(join(dir, 'command-jobs'));
  const job = commandStore.create({ name: 'Preview test', executable: process.execPath, args: [], timeoutSeconds: 10,
    schedule: { kind: 'interval', seconds: 60 }, presentation: { kind: 'preview' }, postRun: { saveStdout: true } });
  const commandRun = commandStore.manual(job.id, { revision: job.revision, requestId: randomUUID() });
  commandStore.finish(commandStore.tick()!, 'succeeded', 0, '<script>not HTML</script>', false, false);
  const app = createApp(workspace, { token, origin, stateDir: dir, commandStore, webDir: resolve('dist/web') });
  const resourceRequests: string[] = [];
  app.server.on('request', request => {
    if (request.url?.startsWith('/preview-test/')) resourceRequests.push(request.url);
  });
  app.server.listen(port, '127.0.0.1'); await once(app.server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    const view = page.getByLabel('Workspace view', { exact: true });
    const iframe = page.locator('.html-preview-pane iframe');
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    await page.goto(`${origin}/#command-run=${commandRun.id}`);
    assert.equal((await page.request.get(origin + previewUrl(first))).status(), 401);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByText('Ready', { exact: true }).waitFor();
    const commandPreview = page.getByRole('region', { name: 'Command output' });
    await commandPreview.getByText('<script>not HTML</script>', { exact: true }).waitFor();
    assert.equal(await commandPreview.locator('script').count(), 0);
    await page.reload();
    await commandPreview.getByText('<script>not HTML</script>', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Close job preview' }).click();
    await view.selectOption('preview');
    await page.getByText('No HTML files in this conversation yet.').waitFor();
    await view.selectOption('chat');
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Make a report');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const open = page.getByRole('button', { name: 'Preview quarterly.html', exact: true });
    await open.waitFor();
    assert.equal(await iframe.count(), 0);
    assert.equal(requests.some(url => url.endsWith('/html-preview')), false);
    await open.click();
    const frame = iframe.contentFrame();
    const heading = frame.getByRole('heading', { name: 'Quarterly report' });
    await heading.waitFor();
    assert.equal(await heading.evaluate(el => getComputedStyle(el).color), 'rgb(10, 20, 30)');
    await frame.getByRole('img', { name: 'Embedded chart' }).evaluate(async img => (img as HTMLImageElement).decode());
    await heading.click();
    await frame.getByText('External link').click();
    assert.equal(await frame.locator('script, form, iframe, link, [http-equiv], [onclick], [href], [srcset], [ping], [data-ran]').count(), 0);
    assert.equal(await iframe.getAttribute('sandbox'), '');
    assert.equal(await iframe.evaluate(el => (el as HTMLIFrameElement).contentDocument), null);
    assert.equal(await page.getByLabel('HTML file').locator('option').count(), 3);
    await page.getByLabel('HTML file').selectOption(second.url);
    await frame.getByRole('heading', { name: 'Summary' }).waitFor();
    await view.selectOption('chat');
    await view.selectOption('preview');
    await frame.getByRole('heading', { name: 'Summary' }).waitFor();
    await page.getByLabel('HTML file').selectOption(first.url);
    await heading.waitFor();
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download original', exact: true }).click();
    assert.equal(await readFile((await (await downloadEvent).path())!, 'utf8'), report);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // DevTools can report an attempted CSS load even when CSP blocks it before HTTP.
    assert.deepEqual(resourceRequests, []);
    assert.equal((await page.request.get(origin + previewUrl(textFile))).status(), 404);
    assert.equal((await page.request.get(origin + previewUrl(large))).status(), 413);
    const response = await page.request.get(origin + previewUrl(first));
    assert.match(response.headers()['content-security-policy'], /(?:^|;) ?sandbox;/);
    assert.match(response.headers()['cache-control'], /no-store/);
    const threadId = workspace.state.threadId;
    await view.selectOption('chat');
    await page.getByRole('button', { name: 'Thread & model', exact: true }).click();
    await page.getByRole('button', { name: 'New thread', exact: true }).click();
    await page.getByRole('button', { name: 'Close controls', exact: true }).click();
    await view.selectOption('preview');
    await page.getByText('No HTML files in this conversation yet.').waitFor();
    assert.equal(await iframe.count(), 0);
    await view.selectOption('chat');
    await page.getByRole('button', { name: 'Thread & model', exact: true }).click();
    await page.getByLabel('Thread', { exact: true }).selectOption(threadId);
    await page.getByRole('button', { name: 'Close controls', exact: true }).click();
    await view.selectOption('preview');
    await heading.waitFor();
    await view.selectOption('chat');
    await page.locator('input[type=file]').first().setInputFiles({ name: 'uploaded.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Uploaded HTML</h1>') });
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Here is my own draft');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByRole('button', { name: 'Preview uploaded.html' }).click();
    await frame.getByRole('heading', { name: 'Uploaded HTML' }).waitFor();
  } finally { await browser.close(); await app.close(); commandStore.close(); await workspace.close(); await rm(dir, { recursive: true, force: true }); }
});
