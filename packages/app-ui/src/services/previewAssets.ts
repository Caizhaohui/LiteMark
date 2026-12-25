/**
 * Offscreen preview asset resolution & broken-image fallback helpers.
 *
 * Parses sanitized HTML inside a detached container, resolves all unique local
 * resource references in a single batched IPC call, rewrites `src`/`href`
 * BEFORE mounting into the live preview DOM (eliminating intermediate 404
 * broken-image flashes), and replaces unresolvable/unloadable images with clear
 * localized diagnostic placeholders.
 */

import type { ResolveAssetBatchItem } from "@litemark/shared-protocol";
import { LOCAL_SRC_STASH_ATTR } from "./sanitize";

export interface PreviewImageMessages {
  imgMissing: (src: string) => string;
  imgUnauthorized: (src: string) => string;
  imgUnsaved: (src: string) => string;
  imgLoadFailed: (src: string) => string;
}

export type ResolveAssetsFn = (
  sessionId: string,
  hrefs: string[],
) => Promise<ResolveAssetBatchItem[]>;

export interface PreparePreviewDomOptions {
  sanitizedHtml: string;
  sessionId: string | null;
  filePath: string | null;
  resolveAssets: ResolveAssetsFn;
  messages: PreviewImageMessages;
  isCancelled?: () => boolean;
  doc?: Document;
}

const SKIP_REWRITE_RE = /^(https?:|data:|mailto:|tel:|lmlocal:|#)/i;

interface PendingAssetRef {
  node: Element;
  rawValue: string;
  fromStash: boolean;
}

/** True when `value` is a local asset reference that should be resolved via Rust. */
export function isLocalAssetReference(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (SKIP_REWRITE_RE.test(trimmed) || trimmed.startsWith("//")) {
    return false;
  }
  return true;
}

/**
 * Parse `sanitizedHtml` offscreen, batch-resolve all local asset URLs, apply
 * rewrites or fallbacks, and return the detached container's child nodes ready
 * to mount. Returns `null` if cancelled while awaiting IPC.
 */
export async function preparePreviewFragment(
  opts: PreparePreviewDomOptions,
): Promise<DocumentFragment | null> {
  const doc = opts.doc ?? document;
  const container = doc.createElement("div");
  container.innerHTML = opts.sanitizedHtml;

  const pending: PendingAssetRef[] = [];
  const uniqueHrefs = new Set<string>();

  const selector = `img[src], img[${LOCAL_SRC_STASH_ATTR}], source[src], source[${LOCAL_SRC_STASH_ATTR}]`;
  for (const node of Array.from(container.querySelectorAll(selector))) {
    const stashed = node.getAttribute(LOCAL_SRC_STASH_ATTR);
    const rawValue = (stashed ?? node.getAttribute("src") ?? "").trim();
    if (!rawValue) continue;

    // Stashed paths are always local absolute paths (`file://` or `C:\...`);
    // regular `src` values skip remote/data/already-rewritten schemes.
    if (!stashed && !isLocalAssetReference(rawValue)) {
      continue;
    }

    pending.push({ node, rawValue, fromStash: stashed !== null });
    uniqueHrefs.add(rawValue);
  }

  if (pending.length > 0) {
    if (!opts.sessionId || !opts.filePath) {
      // Unsaved document: relative/local paths cannot be resolved against a
      // document directory yet. Show a clear inline explanation on images.
      for (const ref of pending) {
        markImageFallback(
          doc,
          ref.node,
          ref.rawValue,
          "unsaved",
          opts.messages.imgUnsaved(ref.rawValue),
        );
      }
    } else {
      let resolvedMap = new Map<string, ResolveAssetBatchItem>();
      try {
        const items = await opts.resolveAssets(opts.sessionId, Array.from(uniqueHrefs));
        if (opts.isCancelled?.()) return null;
        for (const item of items) {
          resolvedMap.set(item.href, item);
        }
      } catch (err) {
        if (opts.isCancelled?.()) return null;
        const msg = err instanceof Error ? err.message : String(err);
        resolvedMap = new Map(
          Array.from(uniqueHrefs).map((href) => [
            href,
            { href, ok: false, errorCode: "RENDER_FAILED", errorMessage: msg },
          ]),
        );
      }

      for (const ref of pending) {
        const item = resolvedMap.get(ref.rawValue);
        if (item?.ok && item.url) {
          ref.node.setAttribute("src", item.url);
          if (ref.fromStash) {
            ref.node.removeAttribute(LOCAL_SRC_STASH_ATTR);
          }
          if (ref.node.tagName.toUpperCase() === "IMG") {
            ref.node.setAttribute("data-original-src", ref.rawValue);
          }
        } else {
          const reason = classifyFailureReason(item?.errorCode);
          const message = formatFailureMessage(reason, ref.rawValue, opts.messages);
          markImageFallback(doc, ref.node, ref.rawValue, reason, message);
        }
      }
    }
  }

  // Attach runtime error fallback for all surviving <img> elements (e.g.
  // broken remote URLs or files deleted between resolve and load).
  for (const img of Array.from(container.querySelectorAll("img[src]"))) {
    attachRuntimeImageErrorHandler(doc, img, opts.messages);
  }

  const fragment = doc.createDocumentFragment();
  while (container.firstChild) {
    fragment.appendChild(container.firstChild);
  }
  return fragment;
}

type FailureReason = "missing" | "unauthorized" | "unsaved" | "failed";

function classifyFailureReason(code?: string): FailureReason {
  if (code === "FILE_NOT_FOUND") return "missing";
  if (code === "PATH_NOT_AUTHORIZED") return "unauthorized";
  return "failed";
}

function formatFailureMessage(
  reason: FailureReason,
  rawSrc: string,
  messages: PreviewImageMessages,
): string {
  switch (reason) {
    case "missing":
      return messages.imgMissing(rawSrc);
    case "unauthorized":
      return messages.imgUnauthorized(rawSrc);
    case "unsaved":
      return messages.imgUnsaved(rawSrc);
    default:
      return messages.imgLoadFailed(rawSrc);
  }
}

function markImageFallback(
  doc: Document,
  node: Element,
  rawSrc: string,
  reason: FailureReason,
  message: string,
): void {
  node.removeAttribute("src");
  node.removeAttribute(LOCAL_SRC_STASH_ATTR);
  node.setAttribute("data-missing-src", rawSrc);
  node.setAttribute("data-missing-reason", reason);

  if (node.tagName.toUpperCase() !== "IMG") {
    return;
  }

  // Avoid inserting duplicate fallback badges for the same <img>.
  if (node.nextElementSibling?.classList.contains("preview__img-fallback")) {
    return;
  }

  node.classList.add("preview__img--hidden");
  const fallback = doc.createElement("span");
  fallback.className = "preview__img-fallback";
  fallback.setAttribute("role", "img");
  fallback.setAttribute("aria-label", message);
  fallback.setAttribute("data-missing-src", rawSrc);
  fallback.setAttribute("data-missing-reason", reason);

  const alt = (node.getAttribute("alt") ?? "").trim();
  if (alt) {
    const altEl = doc.createElement("span");
    altEl.className = "preview__img-fallback-alt";
    altEl.textContent = alt;
    fallback.appendChild(altEl);
  }

  const msgEl = doc.createElement("span");
  msgEl.className = "preview__img-fallback-msg";
  msgEl.textContent = message;
  fallback.appendChild(msgEl);

  node.parentNode?.insertBefore(fallback, node.nextSibling);
}

function attachRuntimeImageErrorHandler(
  doc: Document,
  img: Element,
  messages: PreviewImageMessages,
): void {
  img.addEventListener(
    "error",
    () => {
      const displaySrc =
        img.getAttribute("data-original-src") ?? img.getAttribute("src") ?? "";
      markImageFallback(
        doc,
        img,
        displaySrc,
        "failed",
        messages.imgLoadFailed(displaySrc),
      );
    },
    { once: true },
  );
}
