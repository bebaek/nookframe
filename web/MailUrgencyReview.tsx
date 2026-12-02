import { useState } from 'react';
import type { MailReviewPreview, UrgencyReview } from '../shared/mail-urgency';

const endpoint = '/api/mail/urgency';

function MessagePreview({ path, command }: { path: string; command: string }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<MailReviewPreview>();
  const [problem, setProblem] = useState('');
  const [copyStatus, setCopyStatus] = useState('');

  async function toggle() {
    if (open) { setOpen(false); return; }
    setOpen(true); setProblem('');
    if (preview) return;
    try {
      const response = await fetch(`${endpoint}/${path}/preview`, { cache: 'no-store' });
      if (!response.ok) throw new Error();
      setPreview(await response.json());
    } catch { setProblem('Could not load this message. Close and reopen to retry.'); }
  }

  return <>
    <button type="button" className="secondary" aria-expanded={open} onClick={() => void toggle()}>{open ? 'Close message' : 'Read message'}</button>
    {open && <div className="mail-review-preview">
      {problem ? <p role="status">{problem}</p> : !preview ? <p role="status">Loading message…</p> : <>
        {preview.messages.map((message, index) => <article key={index}>
          <strong>{message.subject || '(No subject)'}</strong>
          {(message.from || message.date) && <p className="notification-help">{[message.from, message.date].filter(Boolean).join(' · ')}</p>}
          <p className="mail-review-text" dir="auto">{message.text || 'No text is available for this message.'}</p>
        </article>)}
        {preview.truncated && <p className="notification-help">This preview was shortened.</p>}
      </>}
      <button type="button" className="secondary" onClick={async () => {
        try { await navigator.clipboard.writeText(command); setCopyStatus('Copied.'); }
        catch { setCopyStatus('Could not copy the command.'); }
      }}>Copy command</button>
      {copyStatus && <span role="status"> {copyStatus}</span>}
    </div>}
  </>;
}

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
    <summary>Inbox Review</summary>
    <label><input type="checkbox" checked={review?.enabled ?? false} disabled={busy || !review}
      onChange={event => void update(event.currentTarget.checked ? 'enable' : 'disable')} aria-describedby="mail-urgency-privacy" /> Review unread Inbox mail across all accounts</label>
    <p id="mail-urgency-privacy" className="notification-help">Shows non-promotional mail, including messages without deadlines. Uses Pi’s default provider and model; sends subjects, dates, and short plain-text excerpts. Spam and Trash folders are excluded. No mailbox changes.</p>
    <label><input type="checkbox" checked={!!push?.enabled && pushEnabled} aria-describedby="mail-push-help"
      disabled={busy || !pushEnabled || !push?.available || (!review?.enabled && !push.enabled)}
      onChange={event => void togglePush(event.currentTarget.checked)} /> Notify me about urgent mail</label>
    <p id="mail-push-help" className="notification-help">Requires background browser notifications. Alerts show no mail details and are skipped from 10 p.m. to 7 a.m. in this device’s timezone at opt-in.</p>
    {problem && <p role="alert">{problem}</p>}
    <button type="button" className="secondary" disabled={busy} onClick={() => void update()}>{busy ? 'Loading…' : 'Refresh review'}</button>
    {review?.enabled && (review.accounts.length === 0 ? (busy ? null : <p>No mail accounts to review.</p>) : review.accounts.map(account =>
      <section key={`${account.provider}:${account.id}`} aria-label={`Inbox review for ${account.alias}`}>
        <strong>{account.alias} ({account.provider === 'gmail' ? 'Gmail' : 'Zoho'})</strong>
        {!account.polling && <p className="notification-help">Periodic Gmail sync is paused. Review runs after a manual sync.</p>}
        <p className="notification-help">{account.checkedAt ? `Last successful check ${new Date(account.checkedAt).toLocaleString()}` : 'Waiting for the first check.'}
          {account.reviewed !== null && ` · ${account.reviewed} checked`}</p>
        {account.error && <p role="status">The latest check failed. Check your mail connection and Pi’s default model, sign-in, or quota.</p>}
        {account.limited && <p className="notification-help">Some messages were skipped due to review limits or unavailable content.</p>}
        {!account.items.length && <p>No messages to review.</p>}
        <ul>{account.items.map(item => <li key={item.id}>
          <strong>{item.subject}</strong>
          {item.priority === 'incident' && <p>Possible active incident. Check the source for current status.</p>}
          {item.actionUntil && <p>Possible deadline: {new Date(item.actionUntil).toLocaleString()}. Verify before acting.</p>}
          <MessagePreview path={`${account.provider}/${account.id}/${item.id}`} command={account.provider === 'gmail'
            ? `mailctl read ${account.id}:${item.id}` : `mailctl zoho read ${account.id} ${item.folderId} ${item.id}`} />
          <button type="button" className="secondary" disabled={busy} onClick={() => void update(`${account.provider}/${account.id}/${item.id}/dismiss`)}>Dismiss</button>
        </li>)}</ul>
      </section>))}
  </details>;
}
