import { useEffect, useState } from 'react';

export function CommandPreview({ runId, close }: { runId: string; close: () => void }) {
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/jobs/commands/runs/${runId}/output`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error();
      setText(await response.text());
    }).catch(() => { if (!controller.signal.aborted) setError('Saved output is unavailable on this instance.'); });
    return () => controller.abort();
  }, [runId]);
  return <section className="command-preview" aria-label="Command output">
    <button type="button" onClick={close}>Close job preview</button>
    {text !== undefined ? <pre>{text || '(No output)'}</pre> : <p role="status">{error || 'Loading job output…'}</p>}
  </section>;
}
