/**
 * Extract a structured table-of-contents from crossnote's rendered `tocHTML`.
 *
 * crossnote 0.9.31 emits each TOC entry wrapped in a level-annotated element
 * (verified against the published bundle):
 *   <summary class="md-toc-link-wrapper" data-level="1">
 *     <a href="#heading-id" class="md-toc-link">Heading</a>
 *   </summary>
 * Leaf entries use a <div> wrapper instead of <summary>+<details>. The
 * `data-level` attribute is 0-based relative to the shallowest heading, so
 * the absolute level is `data-level + 1`.
 *
 * We walk it without a DOM library (the structure is simple and stable) to
 * keep the sidecar dependency-light.
 */

export interface TocEntry {
  level: number;
  text: string;
  id: string;
}

/** Wrapper + anchor: captures data-level, href fragment, and inner text. */
const WRAPPED_ANCHOR_RE =
  /<(?:summary|div)[^>]*\bdata-level="(\d+)"[^>]*>\s*<a[^>]*href="#([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/** Bare anchor fallback for output shapes without data-level wrappers. */
const ANCHOR_RE = /<a[^>]*href="#([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/**
 * Parse TOC anchors out of the rendered TOC HTML. Returns entries in document
 * order. Falls back to level 1 for every entry when no nesting signal is
 * available.
 */
export function extractToc(tocHTML: string): TocEntry[] {
  const entries: TocEntry[] = [];
  if (!tocHTML) return entries;

  let match: RegExpExecArray | null;
  WRAPPED_ANCHOR_RE.lastIndex = 0;
  while ((match = WRAPPED_ANCHOR_RE.exec(tocHTML)) !== null) {
    const level = Number.parseInt(match[1], 10) + 1;
    const id = decodeHtmlEntities(match[2]);
    const text = stripTags(decodeHtmlEntities(match[3])).trim();
    if (id) {
      entries.push({ level: Number.isFinite(level) ? level : 1, text, id });
    }
  }
  if (entries.length > 0) return entries;

  ANCHOR_RE.lastIndex = 0;
  while ((match = ANCHOR_RE.exec(tocHTML)) !== null) {
    const id = decodeHtmlEntities(match[1]);
    const text = stripTags(decodeHtmlEntities(match[2])).trim();
    if (id) {
      entries.push({ level: 1, text, id });
    }
  }
  return entries;
}

/** Strip HTML tags and collapse whitespace. */
function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
}

/** Decode the handful of HTML entities crossnote is known to emit in anchors. */
function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}
