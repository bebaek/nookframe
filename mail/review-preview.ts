import sanitizeHtml from 'sanitize-html';

// Convert HTML-only mail to text on the server. No markup, attributes, or URLs
// from attributes reach the browser, and no resources are fetched.
export function mailPreviewText(html: string) {
  const spaced = html.replace(/<\/?(?:p|div|br|tr|li|h[1-6])\b[^>]*>/gi, '\n');
  const escaped = sanitizeHtml(spaced, {
    allowedTags: [], allowedAttributes: {},
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'svg', 'math', 'template', 'xmp', 'plaintext', 'noembed', 'noframes', 'head'],
  });
  return escaped.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity: string) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[entity]!)
    .replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
