import { useState } from 'react';
import type { UrgencyReview } from '../shared/mail-urgency';

const endpoint = '/api/mail/urgency';

export function MailUrgencyReview({ pushEnabled }: { pushEnabled: boolean }) {
  const [review, setReview] = useState<UrgencyReview>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [push, setPush] = useState<{ available: boolean; enabled: boolean }>();

  async function update(action?: string) {
    if (busy) return;
    setBusy(true); setProblem('');
    const toggle = action === 'enable' || action === 'disable';
    if (toggle) setReview({ enabled: action === 'enable', accounts: [] });
    let saved = false;
    try {
      if (action) {
        const response = await fetch(`${endpoint}/${action}`, { method: 'POST' });
        if (!response.ok) {
          if (toggle) setReview(review);
          setProblem(response.status === 409 ? 'Review is busy. Try again shortly.' : 'Could not update mail review.'); return;
        }
        saved = true;
      }
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error();
      setReview(await response.json());
      const pushResponse = await fetch('/api/push/mail');
      if (pushResponse.ok) setPush(await pushResponse.json());
    } catch {
      if (toggle && !saved) setReview(review);
      setProblem('Could not refresh mail review.');
    }
    finally { setBusy(false); }
  }

  async function togglePush(enabled: boolean) {
    setBusy(true); setProblem('');
    try {
      const response = await fetch('/api/push/mail', enabled ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      } : { method: 'DELETE' });
      if (!response.ok) throw new Error();
      setPush({ available: true, enabled });
    } catch { setProblem('Could not update urgent mail notifications.'); }
    finally { setBusy(false); }
  }

  return <details id="mail-urgency" className="mail-urgency" onToggle={event => { if (event.currentTarget.open) void update(); }}>
    <summary>Mail urgency review</summary>
    <label><input type="checkbox" checked={review?.enabled ?? false} disabled={busy || !review}
      onChange={event => void update(event.currentTarget.checked ? 'enable' : 'disable')} aria-describedby="mail-urgency-privacy" /> Review all mail accounts</label>
    <p id="mail-urgency-privacy" className="notification-help">Uses Pi’s default provider and model for all connected accounts. Sends subjects, dates, and short plain-text excerpts to that provider. No mailbox changes.</p>
    <label><input type="checkbox" checked={!!push?.enabled && pushEnabled} aria-describedby="mail-push-help"
      disabled={busy || !pushEnabled || !push?.available || (!review?.enabled && !push.enabled)}
      onChange={event => void togglePush(event.currentTarget.checked)} /> Notify me about urgent mail</label>
    <p id="mail-push-help" className="notification-help">Requires background browser notifications. Alerts show no mail details and are skipped from 10 p.m. to 7 a.m. in this device’s timezone at opt-in.</p>
    {problem && <p role="alert">{problem}</p>}
    <button type="button" className="secondary" disabled={busy} onClick={() => void update()}>{busy ? 'Loading…' : 'Refresh review'}</button>
    {review?.enabled && (review.accounts.length === 0 ? (busy ? null : <p>No mail accounts to review.</p>) : review.accounts.map(account =>
      <section key={`${account.provider}:${account.id}`} aria-label={`Urgency review for ${account.alias}`}>
        <strong>{account.alias} ({account.provider === 'gmail' ? 'Gmail' : 'Zoho'})</strong>
        {!account.polling && <p className="notification-help">Periodic Gmail sync is paused. Review runs after a manual sync.</p>}
        <p className="notification-help">{account.checkedAt ? `Last successful check ${new Date(account.checkedAt).toLocaleString()}` : 'Waiting for the first check.'}
          {account.reviewed !== null && ` · ${account.reviewed} checked`}</p>
        {account.error && <p role="status">The latest check failed. Check your mail connection and Pi’s default model, sign-in, or quota.</p>}
        {account.limited && <p className="notification-help">Some messages were skipped due to review limits or unavailable content.</p>}
        {!account.items.length && <p>No flagged messages.</p>}
        <ul>{account.items.map(item => <li key={item.id}>
          <strong>{item.subject}</strong>
          <p>{item.actionUntil ? `Act by ${new Date(item.actionUntil).toLocaleString()}, according to Pi’s review. ` : ''}Verify the details before acting.</p>
          <details><summary>Open with mailctl</summary><code>{account.provider === 'gmail'
            ? `mailctl read ${account.id}:${item.id}` : `mailctl zoho read ${account.id} ${item.folderId} ${item.id}`}</code></details>
          <button type="button" className="secondary" disabled={busy} onClick={() => void update(`${account.provider}/${account.id}/${item.id}/dismiss`)}>Not urgent</button>
        </li>)}</ul>
      </section>))}
  </details>;
}
