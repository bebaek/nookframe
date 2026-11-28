import { join } from 'node:path';
import type { OpenAIQuota, OpenAIQuotaWindow } from '../shared/openai-quota.js';

// This is Codex's internal read-only usage endpoint, not an OpenAI API quota API.
const endpoint = 'https://chatgpt.com/backend-api/wham/usage';
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

export function parseOpenAIQuota(raw: unknown, checkedAt: number): OpenAIQuota {
  const limit = object(object(raw).rate_limit);
  const windows: OpenAIQuotaWindow[] = [];
  for (const [key, kind] of [['primary_window', 'Primary'], ['secondary_window', 'Secondary']] as const) {
    const window = object(limit[key]);
    const used = number(window.used_percent);
    if (used === undefined) continue;
    const duration = number(window.limit_window_seconds);
    const epoch = number(window.reset_at);
    const after = number(window.reset_after_seconds);
    const reset = epoch !== undefined ? epoch * 1000 : after !== undefined ? checkedAt + after * 1000 : undefined;
    windows.push({ kind, remainingPercent: Math.max(0, 100 - used),
      ...(duration ? { durationSeconds: duration } : {}),
      ...(reset !== undefined && Number.isFinite(new Date(reset).getTime()) ? { resetsAt: reset } : {}) });
  }
  return windows.length ? { status: 'ok', checkedAt, windows } : { status: 'unavailable' };
}

export function createOpenAIQuotaReader(agentDir: string) {
  return openAIQuotaReader(async signal => {
    // Use the same Pi profile as foreground chat. Pi owns OAuth refresh and file locking.
    // Do not load project extensions, custom providers, or refresh model catalogs.
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
    const resolved = await runtime.getAuth('openai-codex', { signal });
    return resolved?.source === 'OAuth' ? resolved.auth.apiKey : undefined;
  });
}

export function openAIQuotaReader(resolveAccess: (signal: AbortSignal) => Promise<string | undefined>, request = fetch, now = Date.now) {
  async function check(): Promise<OpenAIQuota> {
    try {
      const signal = AbortSignal.timeout(20_000);
      const access = await resolveAccess(signal);
      if (!access) return { status: 'sign-in-required' };
      const claims = object(JSON.parse(Buffer.from(access.split('.')[1] ?? '', 'base64url').toString('utf8')));
      const account = object(claims['https://api.openai.com/auth']).chatgpt_account_id;
      if (typeof account !== 'string' || !account) return { status: 'sign-in-required' };
      const response = await request(endpoint, {
        headers: { Authorization: `Bearer ${access}`, 'ChatGPT-Account-Id': account, 'User-Agent': 'codex-cli', Accept: 'application/json' },
        redirect: 'error', signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: response.status === 401 ? 'sign-in-required' : response.status === 429 ? 'rate-limited' : 'unavailable' };
      }
      return parseOpenAIQuota(await response.json(), now());
    } catch {
      // Never send or log provider errors, raw payloads, credentials, or account IDs.
      return { status: 'unavailable' };
    }
  }
  let pending: Promise<OpenAIQuota> | undefined;
  return () => pending ??= check().finally(() => { pending = undefined; });
}
