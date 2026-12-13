import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from '../server/thread-title-extension.js';

test('chat can replace an existing thread name repeatedly without presence or blank titles', async () => {
  let name = 'Scheduled review';
  let rename: any;
  extension({
    registerTool(tool: any) { if (tool.name === 'rename_thread') rename = tool; },
    getSessionName: () => name,
    setSessionName(title: string) { name = title; },
  } as unknown as ExtensionAPI);
  await rename.execute('first', { title: 'Follow-up' });
  assert.equal(name, 'Follow-up');
  await rename.execute('second', { title: 'Resolved' });
  await assert.rejects(rename.execute('invalid', { title: ' ' }));
  assert.equal(name, 'Resolved');
});
