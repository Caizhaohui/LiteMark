/**
 * Defense-in-depth HTML sanitization for the preview pane (§8.4).
 *
 * Crossnote already sanitizes server-side, but the frontend MUST still run
 * DOMPurify before inserting HTML into the DOM. Never pass raw sidecar HTML
 * to `dangerouslySetInnerHTML`.
 */

import DOMPurify from "dompurify";

/** Schemes allowed on href/src after sanitization. */
const ALLOWED_URI_REGEXP =
  /^(?![/\\]{2})(?:(?:https?|mailto|tel|lmlocal):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

/**
 * CSS constructs that must never survive in a `style` attribute:
 * `url(...)` can exfiltrate to / load from remote origins (the URI regexp
 * above does not apply to CSS), and the rest are legacy script vectors.
 * A style containing any of these is dropped wholesale (conservative).
 */
const DANGEROUS_CSS_RE =
  /url\s*\(|expression\s*\(|javascript:|-moz-binding|behavior\s*:|@import/i;

/**
 * Sanitize rendered Markdown HTML for safe insertion into the preview.
 * Keeps SVG (Mermaid) and math markup; strips scripts, event handlers,
 * iframes, and javascript: URLs.
 */
export function sanitizePreviewHtml(dirty: string): string {
  return DOMPurify.sanitize(dirty, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    // Keep common Markdown/math/code classes and ids for themes + TOC anchors.
    ADD_ATTR: ["target", "class", "id", "style", "viewBox", "xmlns", "fill", "stroke"],
    ADD_TAGS: [
      "foreignObject",
      // KaTeX uses these annotation elements.
      "annotation",
      "semantics",
      "math",
      "mrow",
      "mi",
      "mo",
      "mn",
      "msup",
      "msub",
      "mfrac",
      "msqrt",
      "mtext",
    ],
    FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "input", "button", "base", "meta", "link"],
    FORBID_ATTR: [
      "onerror",
      "onload",
      "onclick",
      "onmouseover",
      "onfocus",
      "onblur",
      "onsubmit",
      "formaction",
      "xlink:href",
    ],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOWED_URI_REGEXP,
    // Never keep HTML comments that could hide scripts.
    ALLOW_DATA_ATTR: false,
  });
}

// Hook: force-rel noreferrer on external anchors; block javascript: leftovers;
// scrub dangerous CSS; strip residual event handlers. Uses `Element` (not
// HTMLElement) so SVG-namespace nodes (Mermaid <svg>, MathML annotations) get
// the same treatment — SVGElement is not an HTMLElement.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (!(node instanceof Element)) return;
  // Anchor tags: HTML serializes as "A", SVG anchors as "a".
  if (node.tagName === "A" || node.tagName === "a") {
    const href = node.getAttribute("href") ?? "";
    if (/^\s*javascript:/i.test(href)) {
      node.removeAttribute("href");
    } else if (/^https?:/i.test(href) || /^mailto:/i.test(href) || /^tel:/i.test(href)) {
      node.setAttribute("rel", "noopener noreferrer");
      // Leave target unset; we intercept clicks and open via Rust.
    }
  }
  if (node.hasAttribute("style")) {
    const css = node.getAttribute("style") ?? "";
    if (DANGEROUS_CSS_RE.test(css)) {
      node.removeAttribute("style");
    }
  }
  // Strip any residual event-handler attributes DOMPurify might leave.
  for (const attr of Array.from(node.attributes)) {
    if (attr.name.toLowerCase().startsWith("on")) {
      node.removeAttribute(attr.name);
    }
  }
});
