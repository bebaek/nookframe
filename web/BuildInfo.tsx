import { useEffect, useState } from 'react';

declare const __NOOKFRAME_BUILD__: { version: string; revision: string };

export function BuildInfo() {
  const { version, revision } = __NOOKFRAME_BUILD__;
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(revision);
      setFeedback('Copied');
    } catch {
      setFeedback('Copy failed');
    }
  }

  return <p className="build-info">
    Nookframe v{version}
    {revision && <> · <button type="button" title="Copy full commit hash" aria-label={`Copy commit ${revision.slice(0, 12)}`} onClick={copy}>{revision.slice(0, 12)}</button> <span role="status">{feedback}</span></>}
  </p>;
}
