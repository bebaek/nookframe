import { createContext, useContext, useEffect, useState } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math-extended';
import rehypeKatex from 'rehype-katex';
import type { ResponseImage } from '../shared/protocol';
import { PreviewButton, publishedHtmlArtifact, type OpenHtmlPreview } from './HtmlPreview';

export function inlineImageUrl(url: string) {
  return /^\/(?:photos|response-images)\/[a-f0-9]{64}$/.test(url) || /^\/artifacts\/[a-f0-9]{64}\/[a-f0-9]{64}\/(?:preview|full)$/.test(url);
}
function safeLink(url: string) {
  return /^(?:https?:\/\/|mailto:)/i.test(url) || inlineImageUrl(url) || /^\/(?:artifacts|files)\/[a-f0-9]{64}\/[a-f0-9]{64}\/download$/.test(url) ? url : '';
}
function ImagePreview({ url, description }: { url: string; description: string }) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  if (!inlineImageUrl(url)) return safeLink(url) ? <a href={url} target="_blank" rel="noreferrer">{description || 'External image'} (external image)</a> : <span>{description || 'Image unavailable'}</span>;
  return <span className="response-image">
    {status !== 'failed' && <a href={url.startsWith('/artifacts/') ? url.replace(/\/preview$/, '/full') : url} target="_blank" rel="noreferrer" aria-label={`Open full size: ${description}`}><img src={url} alt={description} loading="lazy" onLoad={() => setStatus('loaded')} onError={() => setStatus('failed')} /></a>}
    {status === 'loading' && <small className="image-loading" role="status">Loading image…</small>}
    {status === 'failed' && <small>{description}: image unavailable</small>}
  </span>;
}
export function ResponseImages({ images }: { images?: ResponseImage[] }) {
  return images?.length ? <div className="response-images">{images.map(image => <ImagePreview key={image.id} url={image.url} description={image.description || 'Response image'} />)}</div> : null;
}
const PreviewContext = createContext<OpenHtmlPreview | undefined>(undefined);
function textContent(node: { type: string; value?: string; children?: { type: string }[] }): string {
  return node.type === 'text' ? node.value ?? '' : node.children?.map(textContent).join('') ?? '';
}
const MarkdownLink: NonNullable<Components['a']> = ({ href, children, node }) => {
  const open = useContext(PreviewContext);
  if (!href) return <span>{children}</span>;
  const artifact = open && node && publishedHtmlArtifact(textContent(node), href);
  return <><a href={href} target="_blank" rel="noreferrer">{children}</a>{open && artifact && <PreviewButton artifact={artifact} open={open} />}</>;
};
// Stable component identities preserve image loading state during streaming updates.
const markdownComponents: Components = {
    table: ({ children }) => <div className="markdown-table" role="region" aria-label="Markdown table" tabIndex={0}><table>{children}</table></div>,
    a: MarkdownLink,
    img: ({ src, alt }) => <ImagePreview key={typeof src === 'string' ? src : ''} url={typeof src === 'string' ? src : ''} description={alt || 'Response image'} />,
};
export function MessageContent({ text, openPreview, streaming = false }: { text: string; openPreview?: OpenHtmlPreview; streaming?: boolean }) {
  const [raw, setRaw] = useState(false);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2500);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('Copied');
    } catch {
      setFeedback('Copy failed');
    }
  }
  return <>
    <div className="response-heading">
      <label>{streaming ? 'pi · writing' : 'assistant'}</label>
      {text && <div className="response-actions">
        <button type="button" aria-label="Markdown source" aria-pressed={raw} title={raw ? 'Show rendered Markdown' : 'Show Markdown source'} onClick={() => setRaw(!raw)}>{'</>'}</button>
        <button type="button" aria-label="Copy Markdown" title="Copy Markdown" onClick={copy}><span role="status">{feedback || 'Copy'}</span></button>
      </div>}
    </div>
    {raw ? <pre className="markdown-source">{text}</pre> : <PreviewContext.Provider value={openPreview}><div className="markdown"><Markdown remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: false }]]} rehypePlugins={[[rehypeKatex, { output: 'mathml', trust: false, maxSize: 10 }]]} skipHtml urlTransform={safeLink} components={markdownComponents}>{text}</Markdown></div></PreviewContext.Provider>}
  </>;
}
