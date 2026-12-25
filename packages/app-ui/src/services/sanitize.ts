/**
 * Defense-in-depth HTML sanitization for the preview pane (§8.4).
 *
 * Crossnote already sanitizes server-side, but the frontend MUST still run
 * DOMPurify before inserting HTML into the DOM. Never pass raw sidecar HTML
 * to `dangerouslySetInnerHTML`.
 */

import DOMPurify from "dompurify";

/**
 * Schemes allowed on href/src after sanitization.
 * Allows http(s), mailto, tel, lmlocal, safe relative paths, and raster
 * base64 `data:image/*` (further restricted to <img>/<source> in the hook
 * below). Blocks `file:`, `javascript:`, `data:image/svg+xml`, `data:text/html`,
 * and protocol-relative `//` URLs.
 */
const ALLOWED_URI_REGEXP =
  /^(?![/\\]{2})(?:(?:https?|mailto|tel|lmlocal):|data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

/** Raster data URIs allowed exclusively on <img>/<source> `src`. */
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,[a-z0-9+/=\s]+$/i;

/**
 * Local absolute image paths (file:// URLs or Windows drive-letter paths like
 * `C:\...`) that crossnote or the author may emit. Raw `file:` MUST NEVER
 * survive in `src`; instead we stash the path in `data-lm-local-src` on
 * <img>/<source> so the preview asset pipeline can ask Rust to authorize and
 * rewrite it to the custom `lmlocal` protocol (or show a clear error).
 */
const LOCAL_ABSOLUTE_SRC_RE = /^(?:file:\/\/|[a-zA-Z]:[\\/])/i;

/** Attribute name used to pass local absolute image paths to PreviewPane safely. */
export const LOCAL_SRC_STASH_ATTR = "data-lm-local-src";

/**
 * CSS constructs that must never survive in a `style` attribute:
 * `url(...)` can exfiltrate to / load from remote origins (the URI regexp
 * above does not apply to CSS), and the rest are legacy script vectors.
 * A style containing any of these is dropped wholesale (conservative).
 */
const DANGEROUS_CSS_RE =
  /url\s*\(|expression\s*\(|javascript:|-moz-binding|behavior\s*:|@import/i;

/**
 * Per-node stash populated in `beforeSanitizeAttributes` and re-applied in
 * `afterSanitizeAttributes` (after DOMPurify's own attribute/URI filtering).
 * Using a WeakMap avoids adding `data-lm-local-src` to `ADD_ATTR`, which means:
 * 1. DOMPurify's `ALLOW_DATA_ATTR: false` strips any author-forged `data-*`
 *    attributes automatically (including forged `data-lm-local-src`).
 * 2. Legitimate `file://` or Windows drive-letter `src` values on `<img>` /
 *    `<source>` are safely carried as an inert metadata attribute without
 *    triggering DOMPurify's URI whitelist (and NEVER survive in `src`).
 */
const stashedLocalSrc = new WeakMap<Element, string>();

/**
 * Sanitize rendered Markdown HTML for safe insertion into the preview.
 * Keeps SVG (Mermaid) and math markup; strips scripts, event handlers,
 * iframes, and javascript: URLs.
 */
export function sanitizePreviewHtml(dirty: string): string {
  return DOMPurify.sanitize(dirty, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    // Keep common Markdown/math/code classes and ids for themes + TOC anchors.
    ADD_ATTR: [
      "target",
      "class",
      "id",
      "style",
      "viewBox",
      "xmlns",
      "fill",
      "stroke",
    ],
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
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "base",
      "meta",
      "link",
    ],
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
    // Never keep author-supplied HTML data-* attributes.
    ALLOW_DATA_ATTR: false,
  });
}

// Before-hook: move `file://` or Windows drive-letter `src` on <img>/<source>
// into `stashedLocalSrc` and remove `src` so raw `file:` never survives in
// `src` while still letting PreviewPane authorize/diagnose the local path.
DOMPurify.addHook("beforeSanitizeAttributes", (node) => {
  if (!(node instanceof Element)) return;
  const tag = node.tagName.toUpperCase();
  if (tag === "IMG" || tag === "SOURCE") {
    const rawSrc = node.getAttribute("src")?.trim();
    if (rawSrc && LOCAL_ABSOLUTE_SRC_RE.test(rawSrc) && !/javascript:/i.test(rawSrc)) {
      stashedLocalSrc.set(node, rawSrc);
      node.removeAttribute("src");
    }
  }
});

// After-hook: restore stashed local src onto inert metadata attr; force-rel
// noreferrer on external anchors; block javascript: and non-image data: URIs;
// scrub dangerous CSS; strip residual event handlers. Uses `Element` (not
// HTMLElement) so SVG-namespace nodes (Mermaid <svg>, MathML annotations) get
// the same treatment.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (!(node instanceof Element)) return;
  const tag = node.tagName.toUpperCase();

  // Re-attach stashed local src ONLY if it originated from our before-hook.
  const stashed = stashedLocalSrc.get(node);
  if (stashed !== undefined) {
    stashedLocalSrc.delete(node);
    if (tag === "IMG" || tag === "SOURCE") {
      node.setAttribute(LOCAL_SRC_STASH_ATTR, stashed);
    }
  }

  // Restrict `data:` URIs exclusively to raster base64 images on IMG/SOURCE.
  for (const attr of ["src", "href"] as const) {
    if (!node.hasAttribute(attr)) continue;
    const val = (node.getAttribute(attr) ?? "").trim();
    if (/^data:/i.test(val)) {
      const allowed =
        attr === "src" &&
        (tag === "IMG" || tag === "SOURCE") &&
        SAFE_RASTER_DATA_URI_RE.test(val);
      if (!allowed) {
        node.removeAttribute(attr);
      }
    }
  }

  // Anchor tags: HTML serializes as "A", SVG anchors as "a".
  if (tag === "A") {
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
