import sanitizeHtml from 'sanitize-html';

export const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024;
export const htmlPreviewPolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export function renderHtmlPreview(data: Buffer) {
  const content = sanitizeHtml(data.toString('utf8'), {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'style', 'img', 'figure', 'figcaption', 'details', 'summary'],
    allowedAttributes: { '*': ['class', 'id', 'style', 'dir', 'lang'], img: ['src', 'alt', 'width', 'height'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'] },
    allowedSchemes: ['data'],
    allowProtocolRelative: false,
    // Relative URLs also pass the scheme check. Only keep inline raster images.
    transformTags: {
      img: (tagName, { src, ...attribs }) => ({ tagName, attribs: /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(src ?? '') ? { ...attribs, src } : attribs }),
    },
    // Inline CSS is intentionally retained; the response CSP blocks its network
    // loads. No href/srcset, active elements, foreign markup or document metadata.
    allowVulnerableTags: true,
    parseStyleAttributes: false,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'svg', 'math', 'template', 'xmp', 'plaintext', 'noembed', 'noframes'],
    nestingLimit: 80,
  });
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>' + content + '</body></html>';
}
