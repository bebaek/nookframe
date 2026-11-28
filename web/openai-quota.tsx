import { useEffect, useRef, useState } from 'react';
import type { OpenAIQuota } from '../shared/openai-quota';

function windowDuration(seconds: number | undefined) {
  if (!seconds) return '';
  if (seconds % 86400 === 0) return ` (${seconds / 86400}d)`;
  if (seconds % 3600 === 0) return ` (${seconds / 3600}h)`;
  return ` (${Math.ceil(seconds / 60)}m)`;
}

export function OpenAIQuotaPanel() {
  const [quota, setQuota] = useState<OpenAIQuota>();
  const [loading, setLoading] = useState(false);
  const pending = useRef<AbortController>(undefined);
  useEffect(() => () => pending.current?.abort(), []);

  async function refresh() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setQuota(undefined);
    try {
      const response = await fetch('/api/openai/quota', { method: 'POST', signal: controller.signal });
      if (!response.ok) throw new Error();
      setQuota(await response.json() as OpenAIQuota);
    } catch {
      if (!controller.signal.aborted) setQuota({ status: 'unavailable' });
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return <section className="openai-quota" aria-label="OpenAI Codex quota">
    <div><strong>OpenAI Codex quota</strong> <button type="button" className="secondary" disabled={loading} onClick={() => void refresh()}>Refresh</button></div>
    <div role="status">
      {loading ? 'Checking…' : !quota ? 'Account limits, separate from conversation tokens.' :
        quota.status === 'ok' ? <>
          <ul>{quota.windows.map(window => <li key={window.kind}>
            {window.kind}{windowDuration(window.durationSeconds)}: {window.remainingPercent.toFixed(1)}% left
            {window.resetsAt !== undefined && ` · resets ${new Date(window.resetsAt).toLocaleString()}`}
          </li>)}</ul>
          <small>Checked {new Date(quota.checkedAt).toLocaleString()}</small>
        </> : quota.status === 'sign-in-required' ? 'Sign in via Terminal → pi → /login → OpenAI Codex (legacy), then refresh.' :
          quota.status === 'rate-limited' ? 'OpenAI is limiting quota checks. Try again later.' : 'Quota unavailable. Try again later.'}
    </div>
  </section>;
}
