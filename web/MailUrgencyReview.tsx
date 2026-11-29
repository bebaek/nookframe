import { useState } from 'react';
import { urgencyReasons, type UrgencyAccount } from '../shared/mail-urgency';

const endpoint = '/api/mail/urgency';

export function MailUrgencyReview() {
  const [accounts, setAccounts] = useState<UrgencyAccount[]>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');

  async function update(action?: string, success = '') {
    if (busy) return;
    setBusy(true); setProblem(''); setNotice('');
    try {
      if (action) {
        const response = await fetch(`${endpoint}/${action}`, { method: 'POST' });
        if (!response.ok) {
          setProblem(response.status === 409 ? 'Mail review is busy or needs a completed index. Try again shortly.' : 'Could not update mail review.');
        } else {
          setNotice(success);
          // Reflect a successful dismiss or disable even if the refresh fails.
          setAccounts(current => current?.map(account => {
            const [id, target] = action.split('/');
            if (account.id !== id) return account;
            if (target === 'enable') return { ...account, enabled: true };
            if (target === 'disable') return { ...account, enabled: false, items: [], checkedAt: null, limited: false };
            return { ...account, items: account.items.filter(item => item.thread !== target) };
          }));
        }
      }
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error();
      setAccounts((await response.json()).accounts);
    } catch { setProblem('Could not refresh mail review.'); }
    finally { setBusy(false); }
  }

  return <details className="mail-urgency" onToggle={event => { if (event.currentTarget.open) void update(); }}>
    <summary>Mail urgency review</summary>
    <p className="notification-help">Opt in per Gmail account. Periodic sync checks new unread Inbox subjects locally. No notifications or mailbox changes.</p>
    <button type="button" className="secondary" disabled={busy} onClick={() => void update()}>{busy ? 'Loading…' : 'Refresh review'}</button>
    {problem && <p role="alert">{problem}</p>}
    {notice && <p role="status">{notice}</p>}
    {accounts?.length === 0 && <p>No Gmail accounts connected.</p>}
    {accounts?.map(account => <section key={account.id} aria-label={`Urgency review for ${account.alias}`}>
      <div className="notification-setting-row">
        <strong>{account.alias}</strong>
        <button type="button" className="secondary" disabled={busy || (!account.enabled && !account.ready)}
          onClick={() => void update(`${account.id}/${account.enabled ? 'disable' : 'enable'}`, account.enabled ? 'Review disabled and saved flags cleared.' : 'Review enabled.')}>
          {account.enabled ? 'Disable and clear review' : 'Enable review'}
        </button>
      </div>
      {!account.ready && <p className="notification-help">Complete an initial Gmail sync and index first.</p>}
      {!account.polling && <p className="notification-help">Periodic Gmail sync is off. No automatic checks will run.</p>}
      {account.enabled && <>
        <p className="notification-help">{account.checkedAt ? `Last checked ${new Date(account.checkedAt).toLocaleString()}` : 'Waiting for the first periodic check.'}</p>
        {account.limited && <p className="notification-help">High mail volume limited the review. Some messages were skipped.</p>}
        {!account.items.length && <p>No flagged messages.</p>}
        <ul>{account.items.map(item => <li key={item.thread}>
          <strong>{item.subject}</strong>
          <p>{urgencyReasons[item.reason]}</p>
          <details><summary>Open with mailctl</summary><code>mailctl read {account.id}:{item.thread}</code></details>
          <button type="button" className="secondary" disabled={busy} onClick={() => void update(`${account.id}/${item.thread}/dismiss`, 'Marked not urgent.')}>Not urgent</button>
        </li>)}</ul>
      </>}
    </section>)}
  </details>;
}
