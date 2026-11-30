import { fromMarkdown } from 'mdast-util-from-markdown';

export type HtmlArtifact = { name: string; downloadUrl: string };
export type OpenHtmlPreview = (artifact: HtmlArtifact) => void;
const fileUrl = /^\/files\/[a-f0-9]{64}\/[a-f0-9]{64}\/download$/;
const downloadLabel = /^Download ([a-zA-Z0-9][a-zA-Z0-9._-]{0,119}) \(\d+ bytes\)$/;

export function htmlArtifact(name: string, downloadUrl: string): HtmlArtifact | undefined {
  if (/\.html?$/i.test(name) && fileUrl.test(downloadUrl)) return { name, downloadUrl };
}

export function publishedHtmlArtifact(label: string, url: string) {
  const match = downloadLabel.exec(label);
  if (match) return htmlArtifact(match[1], url);
}

type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };
export function publishedHtmlArtifacts(markdown: string) {
  if (!markdown.includes('/files/')) return [];
  const artifacts: HtmlArtifact[] = [];
  const label = (node: MarkdownNode): string => node.children?.map(label).join('') ?? node.value ?? '';
  function visit(node: MarkdownNode) {
    if (node.type === 'link' && node.url) {
      const artifact = publishedHtmlArtifact(label(node), node.url);
      if (artifact) artifacts.push(artifact);
    } else node.children?.forEach(visit);
  }
  visit(fromMarkdown(markdown));
  return artifacts;
}

export function PreviewButton({ artifact, open }: { artifact: HtmlArtifact; open: OpenHtmlPreview }) {
  return <button type="button" className="secondary html-preview-open" aria-label={`Preview ${artifact.name}`} onClick={() => open(artifact)}>Preview</button>;
}

export function HtmlPreviewPane({ artifacts, selected, select, visible }: {
  artifacts: HtmlArtifact[]; selected?: HtmlArtifact; select: OpenHtmlPreview; visible: boolean;
}) {
  return <section id="html-preview-pane" role="tabpanel" aria-labelledby="html-preview-tab" className="html-preview-pane" hidden={!visible}>
    {artifacts.length > 0 ? <div className="html-preview-toolbar">
      <label htmlFor="html-preview-file">HTML file</label>
      <select id="html-preview-file" value={selected?.downloadUrl ?? ''} onChange={event => {
        const artifact = artifacts.find(item => item.downloadUrl === event.target.value);
        if (artifact) select(artifact);
      }}>
        <option value="" disabled>Select a file…</option>
        {artifacts.map(artifact => <option key={artifact.downloadUrl} value={artifact.downloadUrl}>{artifact.name}</option>)}
      </select>
      {selected && <a href={selected.downloadUrl} download>Download original</a>}
    </div> : null}
    {selected ? <iframe key={selected.downloadUrl} title={`Preview: ${selected.name}`} sandbox="" referrerPolicy="no-referrer"
      src={selected.downloadUrl.replace(/\/download$/, '/html-preview')} />
      : <p className="html-preview-empty">{artifacts.length ? 'Select an HTML file to preview it.' : 'No HTML files in this conversation yet.'}</p>}
  </section>;
}
