import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { Workspace, type Agent } from '../server/workspace.js';
import { createApp } from '../server/http.js';
import type { PhotoContent } from '../server/photos.js';

test('photos browser: HEIC preview, image-only send, paste/drop, failure retains draft, desktop camera lifecycle, mobile picker', { timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nookframe-photo-browser-'));
  let event: (value: any) => void = () => {};
  const prompts: { text: string; images?: PhotoContent[] }[] = [];
  const model = { provider: 'test', id: 'vision', input: ['text', 'image'] };
  const workspace = new Workspace({
    onEvent(fn: typeof event) { event = fn; return () => {}; },
    async getState() { return { model }; },
    async getAvailableModels() { return [model]; },
    async getEntries() { return { entries: [], leafId: null }; },
    async prompt(text: string, images?: PhotoContent[]) {
      prompts.push({ text, images });
      event({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }, ...(images ?? [])] } });
      event({ type: 'agent_settled' });
    },
    async stop() {},
  } as unknown as Agent, dir);
  await workspace.initialize();
  const { createServer } = await import('node:net');
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const address = reservation.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`, token = 'photo-browser-fixture-'.repeat(4);
  const app = createApp(workspace, { token, origin, stateDir: dir, webDir: resolve('dist/web') });
  app.server.listen(port, '127.0.0.1'); await once(app.server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined, headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByLabel('Access token').fill(token);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByText('Ready', { exact: true }).waitFor();
    const picker = page.locator('input[type=file]').first();
    const send = page.getByRole('button', { name: 'Send', exact: true });
    const input = page.getByLabel('Message', { exact: true });
    await picker.setInputFiles({ name: 'phone.heic', mimeType: 'image/heic', buffer: await readFile('test/fixtures/photos/red.heic') });
    await page.locator('.draft-photo img').waitFor();
    await send.click();
    await page.waitForFunction(() => !document.querySelector('.draft-photo'));
    assert.equal(prompts[0].text, ''); assert.equal(prompts[0].images?.length, 1);
    await page.locator('.message img').waitFor();
    assert.equal(await page.locator('.message img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), true);
    await page.reload();
    await page.getByText('Ready', { exact: true }).waitFor();
    await page.locator('.message img').waitFor();
    const png = await sharp({ create: { width: 50, height: 40, channels: 3, background: 'blue' } }).png().toBuffer();
    const imageBlock = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
    event({ type: 'tool_execution_end', toolCallId: 'image-preview', toolName: 'read', isError: false, result: { content: [imageBlock] } });
    const imageUrl = workspace.state.messages.at(-1)!.tool!.images![0].url;
    event({ type: 'tool_execution_start', toolCallId: 'progress', toolName: 'edit', args: {} });
    let externalRequests = 0;
    page.on('request', request => { if (request.url().includes('external.invalid')) externalRequests++; });
    const markdown = `**Image result**\n\n![Blue chart](${imageUrl})\n\n![Tracking](https://external.invalid/pixel.png)\n\n[unsafe](javascript:alert(1))\n\n<img src="https://external.invalid/raw.png" onerror="alert(1)">`;
    const tableMarkdown = '\n\n| Left | Center | Right | Empty | Unicode | Wide |\n| :--- | :---: | ---: | --- | --- | --- |\n| **Bold** | `code` | 456 | | 한글 🎉 | Long text that should wrap naturally in a table cell. |\n| Left \\| Right | [Example](https://example.com) | 23 | | 日本語 | More text |';
    const equation = String.raw`\[
I=\frac{V_{\mathrm{ref}}}{R}
 =\frac{2.5\ \mathrm{V}}{250\ \mathrm{k\Omega}}
 =10\ \mathrm{\mu A}
\]`;
    const content = markdown + tableMarkdown + '\n\n' + equation + '\n\nInline \\(x^2\\), literal `\\(x^2\\)`, prices $5 and $10.';
    let releaseImage!: () => void;
    const imageGate = new Promise<void>(resolve => { releaseImage = resolve; });
    await page.route(`**${imageUrl}`, async route => {
      await imageGate;
      await route.continue();
    });
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: content } });
    await page.locator('.markdown strong').filter({ hasText: 'Image result' }).waitFor();
    await page.getByRole('table').waitFor();
    const loading = page.locator('.markdown .image-loading');
    await loading.waitFor();
    assert.equal(await loading.evaluate(el => getComputedStyle(el).position), 'absolute');
    releaseImage();
    await loading.waitFor({ state: 'hidden' });
    const streamedImage = await page.locator('.markdown img').elementHandle();
    const tableY = await page.getByRole('table').evaluate(el => el.getBoundingClientRect().top - el.closest('.markdown')!.getBoundingClientRect().top);
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '\n\nImage rendering complete.' } });
    await page.getByText('Image rendering complete.', { exact: true }).waitFor();
    assert.equal(await page.locator('.markdown img').evaluate((el, original) => el === original, streamedImage), true);
    assert.equal(await loading.count(), 0);
    assert.equal(await page.getByRole('table').evaluate(el => el.getBoundingClientRect().top - el.closest('.markdown')!.getBoundingClientRect().top), tableY);
    event({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: content + '\n\nImage rendering complete.\n\nFinal image result.' }] } });
    await page.getByText('Final image result.', { exact: true }).waitFor();
    const table = page.getByRole('table');
    assert.equal(await table.locator('th').count(), 6);
    assert.equal(await table.locator('tbody tr').count(), 2);
    assert.equal(await table.locator('tbody tr').first().locator('td').nth(3).textContent(), '');
    assert.equal(await table.getByText('Left | Right', { exact: true }).count(), 1);
    assert.equal(await table.locator('strong').textContent(), 'Bold');
    assert.equal(await table.locator('code').textContent(), 'code');
    assert.equal(await table.getByRole('link', { name: 'Example' }).getAttribute('href'), 'https://example.com');
    for (const [index, alignment] of ['left', 'center', 'right'].entries()) {
      for (const selector of ['th', 'tbody tr:first-child td']) {
        assert.equal(await table.locator(selector).nth(index).evaluate(el => getComputedStyle(el).textAlign), alignment);
      }
    }
    await page.waitForFunction(() => { const img = document.querySelector('.markdown img') as HTMLImageElement; return img?.complete && img.naturalWidth > 0; });
    assert.equal(await page.locator('.markdown img').count(), 1);
    assert.equal(await page.getByRole('link', { name: 'Tracking (external image)' }).count(), 1);
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0);
    assert.equal(externalRequests, 0);
    assert.equal(await page.getByRole('link', { name: 'Open full size: Blue chart' }).getAttribute('target'), '_blank');
    event({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `![Missing](/response-images/${'0'.repeat(64)})` }] } });
    const missing = page.getByText('Missing: image unavailable', { exact: true });
    await missing.waitFor();
    const response = page.locator('.message.assistant').filter({ hasText: 'Final image result.' });
    const display = response.locator('math[display="block"]');
    assert.equal(await display.locator('mfrac').count(), 2);
    assert.equal(await display.locator('msub').count(), 1);
    assert.equal(await response.locator('math').count(), 2);
    assert.equal(await response.locator('math msup').count(), 1);
    assert.equal(await response.locator('code').filter({ hasText: '\\(x^2\\)' }).count(), 1);
    const source = response.getByRole('button', { name: 'Markdown source' });
    const expected = content + '\n\nImage rendering complete.\n\nFinal image result.';
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(value: string) { document.body.dataset.copied = value; },
    } }));
    for (const raw of [false, true]) {
      if (raw) await source.click();
      const copy = response.getByRole('button', { name: 'Copy Markdown' });
      await copy.scrollIntoViewIfNeeded();
      await copy.click();
      await page.waitForFunction(() => document.body.dataset.copied !== undefined, undefined, { timeout: 3000 });
      assert.equal(await page.evaluate(() => { const value = document.body.dataset.copied; delete document.body.dataset.copied; return value; }), expected);
    }
    assert.equal(await response.locator('.markdown-source').textContent(), expected);
    assert.equal(await response.locator('img').count(), 0);
    assert.ok(await missing.isVisible());
    await source.click();
    await response.getByRole('table').waitFor();
    await page.setViewportSize({ width: 1000, height: 530 });
    await response.evaluate(el => el.scrollIntoView({ block: 'start' }));
    await page.waitForFunction(() => document.querySelector('.transcript')!.scrollTop > 0);
    const position = () => response.evaluate(el => el.getBoundingClientRect().top);
    const before = await position();
    await page.getByRole('button', { name: 'Hide tool calls' }).click();
    assert.equal(await page.locator('.tool-card').count(), 0);
    assert.ok(Math.abs(await position() - before) < 2);
    assert.equal(await page.getByText('edit · running').count(), 0);
    event({ type: 'tool_execution_end', toolCallId: 'progress', toolName: 'edit', isError: true, result: { content: [{ type: 'text', text: 'Edit failed' }] } });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.reload();
    await page.getByText('Ready', { exact: true }).waitFor();
    assert.equal(await page.getByText(/Edit failed/).count(), 0);
    assert.equal(await page.locator('.tool-card').count(), 0);
    await page.getByRole('button', { name: 'Show tool calls' }).click();
    await page.locator('.tool-card.tool-succeeded').waitFor();
    await page.locator('.tool-card.tool-failed').waitFor();
    await page.waitForFunction(() => { const img = document.querySelector('.markdown img') as HTMLImageElement; return img?.complete && img.naturalWidth > 0; });
    await input.fill('look at these');
    for (const kind of ['paste', 'drop']) {
      await page.evaluate(({ data, kind }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(data)], `${kind}.png`, { type: 'image/png' }));
        if (kind === 'paste') document.querySelector('textarea')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
        else document.querySelector('footer')!.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      }, { data: [...png], kind });
      await page.getByText('Uploading attachments…', { exact: true }).waitFor({ state: 'hidden' });
    }
    assert.equal(await page.locator('.draft-photo img').count(), 2);
    assert.equal(await page.locator('.photo-picker small').textContent(), 'Photos are converted to JPEG and stripped of metadata. Originals are not retained. Unsent photos expire after 24 hours. Other files retain their original bytes and are stored durably, including unsent uploads. Up to four attachments, 20 MB each.');
    const large = await sharp({ create: { width: 2400, height: 100, channels: 3, background: 'blue' } }).png().toBuffer();
    await picker.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: large });
    const resizeNotice = page.getByText('Resized to fit within 2048 × 2048 pixels.', { exact: true });
    await resizeNotice.waitFor();
    assert.equal(await resizeNotice.count(), 1);
    assert.equal(await page.locator('.draft-photo').filter({ has: resizeNotice }).locator('img').getAttribute('alt'), 'large.png');
    await page.getByRole('button', { name: 'Remove large.png', exact: true }).click();
    assert.equal(await resizeNotice.count(), 0);
    await page.getByRole('button', { name: 'Remove paste.png', exact: true }).click();
    await picker.setInputFiles({ name: 'invalid.heic', mimeType: 'image/heic', buffer: Buffer.from('invalid') });
    await page.getByRole('button', { name: 'Retry uploads' }).waitFor();
    assert.equal(await input.inputValue(), 'look at these');
    assert.equal(await send.isDisabled(), true);
    await page.getByRole('button', { name: 'Remove invalid.heic', exact: true }).click();
    workspace.state.models[0].images = false;
    await send.click();
    await page.getByText('This model cannot accept photos. Choose an image-capable model.', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'look at these');
    assert.equal(await page.locator('.draft-photo img').count(), 1);
    workspace.state.models[0].images = true;
    await send.click();
    await page.waitForFunction(() => document.querySelector('textarea')!.value === '');
    assert.equal(prompts[1].text, 'look at these'); assert.equal(prompts[1].images?.length, 1);
    // Exercise real getUserMedia with Chromium's fake camera; retain tracks to verify cleanup.
    await page.evaluate(() => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const camera = { tracks: [] as MediaStreamTrack[], mode: 'normal', release: undefined as (() => void) | undefined, requests: 0 };
      (window as any).cameraTest = camera;
      navigator.mediaDevices.getUserMedia = async constraints => {
        camera.requests++;
        if (camera.mode === 'denied') throw new DOMException('Denied', 'NotAllowedError');
        if (camera.mode === 'missing') throw new DOMException('Missing', 'NotFoundError');
        if (camera.mode === 'busy') throw new DOMException('Busy', 'NotReadableError');
        const stream = await original(constraints);
        camera.tracks.push(...stream.getTracks());
        if (camera.mode === 'delayed') await new Promise<void>(resolve => { camera.release = resolve; });
        return stream;
      };
    });
    const cameraButton = page.getByRole('button', { name: 'Camera', exact: true });
    const capture = page.getByRole('button', { name: 'Capture photo', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Take a photo' });
    const options = page.getByRole('button', { name: 'Message options', exact: true });
    assert.equal(await cameraButton.isVisible(), false);
    await options.click();
    assert.equal(await cameraButton.isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await cameraButton.isVisible(), false);
    const openCamera = async () => { await options.click(); await cameraButton.click(); };
    await openCamera();
    await capture.click();
    await page.getByRole('img', { name: 'Captured photo', exact: true }).waitFor();
    await page.waitForFunction(() => (window as any).cameraTest.tracks.every((track: MediaStreamTrack) => track.readyState === 'ended'));
    await page.getByRole('button', { name: 'Retake', exact: true }).click();
    await capture.click();
    await page.getByRole('button', { name: 'Attach photo', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('.draft-photo img').waitFor();
    assert.equal(await page.locator('.draft-photo img').getAttribute('alt'), 'camera-photo.jpg');
    await send.click();
    await page.waitForFunction(() => !document.querySelector('.draft-photo'));
    assert.equal(prompts[2].images?.length, 1);
    assert.equal(prompts[2].images?.[0].mimeType, 'image/jpeg');
    await openCamera();
    await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement)?.videoWidth > 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => (window as any).cameraTest.tracks.every((track: MediaStreamTrack) => track.readyState === 'ended'));
    assert.equal(await page.locator('.draft-photo').count(), 0);
    assert.equal(await options.evaluate(element => element === document.activeElement), true);
    for (const [mode, message] of [['denied', 'Camera permission was denied.'], ['missing', 'No camera was found.'], ['busy', 'The camera is busy or unavailable.']]) {
      await page.evaluate(mode => { (window as any).cameraTest.mode = mode; }, mode);
      await openCamera();
      await dialog.getByRole('alert').filter({ hasText: message }).waitFor();
      assert.equal(await capture.isDisabled(), true);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    await page.evaluate(() => { (window as any).cameraTest.mode = 'delayed'; });
    await openCamera();
    await page.waitForFunction(() => !!(window as any).cameraTest.release);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.evaluate(() => (window as any).cameraTest.release());
    await page.waitForFunction(() => (window as any).cameraTest.tracks.every((track: MediaStreamTrack) => track.readyState === 'ended'));
    assert.equal(await dialog.count(), 0);
    await picker.setInputFiles([0, 1, 2, 3].map(index => ({ name: `limit-${index}.png`, mimeType: 'image/png', buffer: png })));
    await page.waitForFunction(() => document.querySelectorAll('.draft-photo img').length === 4);
    await options.click();
    assert.equal(await cameraButton.isDisabled(), true);
    await page.keyboard.press('Escape');
    for (let index = 0; index < 4; index++) await page.getByRole('button', { name: `Remove limit-${index}.png`, exact: true }).click();
    const mobile = await browser.newPage({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
    await mobile.goto(origin); await mobile.getByLabel('Access token').fill(token);
    await mobile.getByRole('button', { name: 'Connect', exact: true }).click();
    await mobile.getByText('Ready', { exact: true }).waitFor();
    await mobile.getByRole('button', { name: 'Thread & model' }).click();
    await mobile.getByRole('button', { name: 'Hide tool calls' }).click();
    assert.equal(await mobile.locator('.tool-card').count(), 0);
    assert.equal(await mobile.getByText(/Edit failed/).count(), 0);
    assert.equal(await mobile.getByRole('button', { name: 'Camera', exact: true }).isVisible(), false);
    await mobile.getByRole('button', { name: 'Message options', exact: true }).click();
    assert.equal(await mobile.getByRole('button', { name: 'Camera', exact: true }).isVisible(), true);
    assert.equal(await mobile.locator('input[capture]').getAttribute('capture'), 'environment');
    await mobile.getByRole('button', { name: 'Camera', exact: true }).click();
    const chooserPromise = mobile.waitForEvent('filechooser');
    await mobile.getByRole('button', { name: 'Use photo picker', exact: true }).click();
    const chooser = await chooserPromise;
    assert.equal(await chooser.element().getAttribute('capture'), 'environment');
    await mobile.getByRole('table').waitFor();
    assert.equal(await mobile.getByRole('table').getByText('한글 🎉', { exact: true }).count(), 1);
    const scrollRegion = mobile.getByRole('region', { name: 'Markdown table' });
    assert.equal(await scrollRegion.evaluate(el => el.scrollWidth > el.clientWidth), true);
    assert.equal(await scrollRegion.evaluate(el => { el.scrollLeft = 100; return el.scrollLeft > 0; }), true);
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // Generic files work with text-only models and survive transcript reloads.
    workspace.state.threadId = 'files.jsonl';
    await page.reload();
    await page.getByText('Ready', { exact: true }).waitFor();
    workspace.state.models[0].images = false;
    await picker.setInputFiles({ name: 'report.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2') });
    await page.locator('.draft-photo').filter({ hasText: 'Uploaded' }).waitFor();
    assert.equal(await page.locator('.draft-photo img').count(), 0);
    await send.click();
    const attachment = page.getByRole('link', { name: 'Attached file: report.csv (7 bytes)', exact: true });
    await attachment.waitFor();
    const href = await attachment.getAttribute('href');
    assert.match(href!, /^\/files\/[a-f0-9]{64}\/[a-f0-9]{64}\/download$/);
    assert.equal(prompts.at(-1)!.images, undefined);
    assert.match(prompts.at(-1)!.text, /untrusted data/);
    await page.reload();
    await attachment.waitFor();
    const downloadPromise = page.waitForEvent('download');
    await attachment.click();
    const downloaded = await downloadPromise;
    assert.equal(downloaded.suggestedFilename(), 'report.csv');
    assert.equal(await readFile((await downloaded.path())!, 'utf8'), 'a,b\n1,2');
  } finally {
    await browser.close(); await app.close(); await workspace.close(); await rm(dir, { recursive: true, force: true });
  }
});
