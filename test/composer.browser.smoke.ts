import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { Workspace, type Agent } from '../server/workspace.js';
import { createApp } from '../server/http.js';
import type { ClientContext } from '../shared/client-context.js';

test('composer: desktop Enter, multiline, IME, repeat, busy, and mobile', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-composer-'));
  const prompts: string[] = [];
  const contexts: (ClientContext | undefined)[] = [];
  const model = { provider: 'test', id: 'fixture' };
  const workspace = new Workspace({
    onEvent() { return () => {}; },
    async getState() { return { model }; },
    async getAvailableModels() { return [model]; },
    async getEntries() { return { entries: [], leafId: null }; },
    async prompt(text: string) { prompts.push(text); },
    async stop() {},
  } as unknown as Agent, dir, undefined, undefined, false, async context => { contexts.push(context); });
  await workspace.initialize();
  const { createServer } = await import('node:net');
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const address = reservation.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port; await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`, token = 'composer-fixture-'.repeat(4);
  const example = 'Summarize my unread mail <safely>.';
  const app = createApp(workspace, { token, origin, webDir: resolve('dist/web'), promptExamples: [example] });
  app.server.listen(port, '127.0.0.1'); await once(app.server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE_PATH || undefined, headless: true });
  try {
    for (const mobile of [true, false]) {
      const page = await browser.newPage({ isMobile: mobile, hasTouch: mobile, timezoneId: 'Asia/Seoul', permissions: ['geolocation'], geolocation: { latitude: 37.566535, longitude: 126.977969 } });
      await page.goto(origin);
      await page.getByLabel('Access token').fill(token);
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await page.getByText('Ready', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Message', { exact: true }).evaluate(el => el === document.activeElement), !mobile, 'only desktop chat autofocuses');
      // Simulate delayed media/tool layout without a new server snapshot.
      const transcript = page.locator('.transcript');
      await transcript.evaluate(el => {
        const fixture = document.createElement('div');
        fixture.id = 'scroll-fixture';
        fixture.style.height = '2000px';
        el.firstElementChild!.append(fixture);
      });
      const atBottom = () => page.waitForFunction(() => {
        const el = document.querySelector('.transcript')!;
        return el.scrollHeight - el.scrollTop - el.clientHeight < 2;
      });
      await atBottom();
      // Autosizing briefly sets the composer height to zero. That temporary
      // viewport expansion must not be mistaken for a manual upward scroll.
      await page.getByLabel('Message', { exact: true }).fill('typing at the bottom');
      await page.waitForTimeout(100);
      await atBottom();
      await page.getByLabel('Message', { exact: true }).fill('line\n'.repeat(8));
      await page.waitForTimeout(100);
      await atBottom();
      await page.getByLabel('Message', { exact: true }).fill('');
      await page.waitForTimeout(100);
      await atBottom();
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '3000px'; });
      await atBottom();
      await page.setViewportSize({ width: 900, height: 500 });
      await atBottom();
      // Small reading adjustments inside the old 120px follow threshold
      // must survive React renders, redundant scroll events and layout growth.
      await transcript.evaluate(el => { el.scrollTop -= 40; });
      await page.waitForTimeout(100);
      const slightlyUp = await transcript.evaluate(el => el.scrollTop);
      await page.getByLabel('Message', { exact: true }).fill('reading');
      await page.waitForTimeout(100);
      assert.equal(await transcript.evaluate(el => el.scrollTop), slightlyUp, 'renders must preserve a small upward scroll');
      await transcript.dispatchEvent('scroll');
      await transcript.evaluate(el => { el.scrollTop += 10; });
      await page.waitForTimeout(100);
      const readingTop = await transcript.evaluate(el => el.scrollTop);
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '4000px'; });
      await page.waitForTimeout(100);
      assert.equal(await transcript.evaluate(el => el.scrollTop), readingTop, 'layout growth must not pull a reader down');
      await page.getByLabel('Message', { exact: true }).fill('');
      await transcript.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(100);
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '5000px'; });
      await atBottom();
      await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '6000px'; });
      await page.getByRole('tab', { name: 'Chat', exact: true }).click();
      await atBottom();
      // Sending is explicit intent to follow again, even while reading above
      // the bottom. Exercise the mobile Send button and desktop Enter paths.
      await transcript.evaluate(el => { el.scrollTop -= 40; });
      await page.waitForTimeout(100);
      const beforeSend = await transcript.evaluate(el => el.scrollTop);
      await page.getByLabel('Message', { exact: true }).fill('resume following');
      assert.equal(await transcript.evaluate(el => el.scrollTop), beforeSend, 'typing must not resume following');
      if (mobile) await page.getByRole('button', { name: 'Send', exact: true }).click();
      else await page.getByLabel('Message', { exact: true }).press('Enter');
      await page.waitForFunction(() => document.querySelector('textarea')!.value === '');
      assert.deepEqual(prompts, ['resume following']);
      if (!mobile) await page.waitForFunction(() => document.activeElement === document.querySelector('textarea'));
      await atBottom();
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '6500px'; });
      await atBottom();
      // Let ResizeObserver finish recording the new geometry before simulating
      // user scrolling; browser scroll anchoring can reach bottom before it runs.
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await transcript.evaluate(el => { el.scrollTop -= 40; });
      await page.waitForTimeout(100);
      const afterSendReadingTop = await transcript.evaluate(el => el.scrollTop);
      await page.locator('#scroll-fixture').evaluate(el => { el.style.height = '7000px'; });
      await page.waitForTimeout(100);
      assert.equal(await transcript.evaluate(el => el.scrollTop), afterSendReadingTop, 'scrolling up after sending must pause following again');
      // Reset the prompt fixture before the composer/context assertions below.
      workspace.state.busy = false;
      prompts.length = 0;
      contexts.length = 0;
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await page.setViewportSize({ width: 1280, height: 720 });
      const input = page.getByLabel('Message', { exact: true });
      const send = page.getByRole('button', { name: 'Send', exact: true });
      const exampleButton = page.getByRole('button', { name: example, exact: true });
      await exampleButton.click();
      assert.equal(await input.inputValue(), example);
      assert.equal(await input.evaluate(el => el === document.activeElement), true);
      assert.equal(await exampleButton.isDisabled(), true);
      assert.deepEqual(prompts, []);
      // Focus shortcuts preserve drafts and never submit, including when
      // already focused. Terminal retains its own keyboard handling.
      for (const shortcut of ['Control+Enter', 'Meta+Enter']) {
        await input.fill('shortcut draft');
        await page.getByRole('tab', { name: 'Chat', exact: true }).focus();
        await page.keyboard.press(shortcut);
        assert.equal(await input.evaluate(el => el === document.activeElement), true);
        await page.keyboard.press(shortcut);
        assert.equal(await input.inputValue(), 'shortcut draft');
        assert.deepEqual(prompts, []);
      }
      const chatTab = page.getByRole('tab', { name: 'Chat', exact: true });
      await chatTab.focus();
      await chatTab.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
      assert.equal(await input.evaluate(el => el === document.activeElement), false);
      await chatTab.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true });
      assert.equal(await input.evaluate(el => el === document.activeElement), false);
      await page.getByRole('tab', { name: 'Terminal', exact: true }).click();
      await page.keyboard.press('Control+Enter');
      assert.equal(await input.evaluate(el => el === document.activeElement), false);
      await chatTab.click();
      assert.equal(await input.evaluate(el => el === document.activeElement), !mobile, 'returning to chat focuses only on desktop');
      await input.fill('hello');
      if (mobile) {
        await input.press('Enter');
        assert.equal(await input.inputValue(), 'hello\n');
        assert.deepEqual(prompts, []);
        await page.close();
        continue;
      }
      await input.press('Shift+Enter');
      assert.equal(await input.inputValue(), 'hello\n');
      for (const properties of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
        await input.dispatchEvent('keydown', { key: 'Enter', ...properties });
      }
      await page.waitForTimeout(100);
      assert.deepEqual(prompts, []);
      await input.fill('   ');
      await input.press('Enter');
      assert.equal(await send.isDisabled(), true);
      await page.getByRole('button', { name: 'Workspace controls', exact: true }).click();
      await page.getByText('Approximate location available for your next message.', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Share approximate browser location').isChecked(), true);
      // Drive browser failures without waiting for real geolocation timeouts.
      await page.evaluate(() => {
        const requests: { success: PositionCallback; error: PositionErrorCallback | null; options?: PositionOptions }[] = [];
        Object.assign(window, { locationRequests: requests });
        navigator.geolocation.getCurrentPosition = (success, error = null, options) => {
          requests.push({ success, error, options });
        };
      });
      await page.getByLabel('Share approximate browser location').uncheck();
      await page.getByLabel('Share approximate browser location').check();
      const retry = page.getByRole('button', { name: 'Retry location', exact: true });
      await page.getByText('Requesting browser location… This may take up to 60 seconds.', { exact: true }).waitFor();
      assert.equal(await retry.isDisabled(), true);
      await input.fill('chat remains available');
      assert.equal(await send.isDisabled(), false);
      assert.deepEqual(await page.evaluate(() => (window as any).locationRequests[0].options), {
        enableHighAccuracy: false, timeout: 60000, maximumAge: 300000,
      });
      for (const [code, message] of [
        [3, 'Location lookup timed out after 60 seconds. Retry or use a manual city.'],
        [1, 'Location permission denied. Check browser and device permissions, then retry or use a manual city.'],
        [2, 'Browser could not determine your location. Check device location services, then retry or use a manual city.'],
      ] as const) {
        await page.evaluate(code => (window as any).locationRequests.at(-1).error({ code }), code);
        await page.getByText(message, { exact: true }).waitFor();
        assert.equal(await retry.isDisabled(), false);
        await retry.click();
        await page.getByText('Requesting browser location… This may take up to 60 seconds.', { exact: true }).waitFor();
      }
      // A callback arriving after sharing is turned off must not restore location.
      await page.getByLabel('Share approximate browser location').uncheck();
      await page.evaluate(() => (window as any).locationRequests.at(-1).success({ coords: { latitude: 1, longitude: 2 } }));
      await page.getByLabel('Share approximate browser location').check();
      await page.getByText('Requesting browser location… This may take up to 60 seconds.', { exact: true }).waitFor();
      await page.evaluate(() => (window as any).locationRequests.at(-1).success({ coords: { latitude: 37.566535, longitude: 126.977969 } }));
      await page.getByText('Approximate location available for your next message.', { exact: true }).waitFor();
      assert.equal(await retry.isDisabled(), false);
      await page.getByLabel('Timezone override (optional)').fill('Invalid/Place');
      assert.equal(await send.isDisabled(), true);
      await page.getByLabel('Timezone override (optional)').fill('');
      await page.getByLabel('Share approximate city').check();
      await page.getByLabel('City (optional)', { exact: true }).fill('Seoul');
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Workspace controls', exact: true }).click();
      assert.equal(await page.getByLabel('City (optional)', { exact: true }).inputValue(), 'Seoul');
      await page.getByText('Approximate location available for your next message.', { exact: true }).waitFor();
      assert.doesNotMatch(await page.evaluate(() => localStorage.getItem('nookframe.client-context')!), /latitude|longitude/);
      await page.getByRole('button', { name: 'Close controls', exact: true }).click();
      await input.fill('hello\nworld');
      await send.click();
      await page.waitForFunction(() => document.querySelector('textarea')!.value === '');
      assert.deepEqual(prompts, ['hello\nworld']);
      await page.waitForFunction(() => document.activeElement === document.querySelector('textarea'));
      assert.deepEqual(contexts, [{ timezone: 'Asia/Seoul', timezoneSource: 'browser', city: 'Seoul', location: { latitude: 37.57, longitude: 126.98, source: 'browser' } }]);
      await input.fill('keep while busy');
      await input.press('Enter');
      assert.equal(await send.count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).isEnabled(), true);
      assert.equal(await input.inputValue(), 'keep while busy');
      await page.waitForTimeout(100);
      assert.equal(prompts.length, 1);
      // A subsequent browser request must replace, not inherit, shared hints.
      workspace.state.busy = false;
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Workspace controls', exact: true }).click();
      await page.getByLabel('Share approximate city').uncheck();
      await page.getByLabel('Share approximate browser location').uncheck();
      await page.getByLabel('Timezone override (optional)').fill('America/New_York');
      await page.getByRole('button', { name: 'Close controls', exact: true }).click();
      await input.fill('manual timezone');
      await send.click();
      await page.waitForFunction(() => document.querySelector('textarea')!.value === '');
      assert.deepEqual(contexts[1], { timezone: 'America/New_York', timezoneSource: 'manual' });
      workspace.state.busy = false;
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Workspace controls', exact: true }).click();
      assert.equal(await page.getByLabel('Share approximate browser location').isChecked(), false);
      await page.getByLabel('Share timezone', { exact: true }).uncheck();
      await page.getByRole('button', { name: 'Close controls', exact: true }).click();
      await input.fill('nothing shared');
      await send.click();
      await page.waitForFunction(() => document.querySelector('textarea')!.value === '');
      assert.equal(contexts.length, 3);
      assert.equal(contexts[2], undefined);
      workspace.state.busy = false;
      workspace.state.messages = [
        { id: 100, role: 'user', text: 'oldest prompt', details: '' },
        { id: 101, role: 'assistant', text: 'not input history', details: '' },
        { id: 102, role: 'user', text: '', details: '' },
        { id: 103, role: 'user', text: 'newest\nmultiline prompt', details: '' },
      ];
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await input.fill('unsent draft');
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'unsent draft');
      await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'newest\nmultiline prompt');
      await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'oldest prompt');
      await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'oldest prompt');
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'newest\nmultiline prompt');
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'unsent draft');
      await input.press('ArrowUp');
      await input.fill('edited recall');
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'edited recall', 'editing ends history navigation');
      await input.press('ArrowUp');
      await input.evaluate(el => { const textarea = el as HTMLTextAreaElement; textarea.setSelectionRange(textarea.value.length, textarea.value.length); });
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'edited recall', 'new traversal preserves edited draft');
      await input.fill('first\nsecond');
      await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'first\nsecond', 'Up within multiline input moves the caret');
      await input.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(0, 0));
      await input.press('ArrowDown');
      assert.equal(await input.inputValue(), 'first\nsecond', 'Down within multiline input moves the caret');
      await input.fill('protected');
      for (const properties of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }]) {
        await input.dispatchEvent('keydown', { key: 'ArrowUp', ...properties });
        assert.equal(await input.inputValue(), 'protected');
      }
      await input.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(0, 4));
      await input.press('ArrowUp');
      assert.equal(await input.inputValue(), 'protected', 'selected text is not replaced');

      workspace.state.available = false;
      await page.reload();
      await page.getByText('Ready', { exact: true }).waitFor();
      await input.click({ timeout: 3000 });
      assert.equal(await input.evaluate(el => el === document.activeElement), true);
      await page.keyboard.type('Draft while unavailable');
      assert.equal(await input.inputValue(), 'Draft while unavailable');
      assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
      workspace.state.available = true;
      await page.close();
    }
  } finally {
    await browser.close(); await app.close(); await workspace.close();
    await rm(dir, { recursive: true, force: true });
  }
});
