// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  preparePreviewFragment,
  type PreviewImageMessages,
  type ResolveAssetsFn,
} from "../src/services/previewAssets";
import { LOCAL_SRC_STASH_ATTR } from "../src/services/sanitize";

const messages: PreviewImageMessages = {
  imgMissing: (src) => `Missing image: ${src}`,
  imgUnauthorized: (src) => `Unauthorized image: ${src}`,
  imgUnsaved: (src) => `Save document to view: ${src}`,
  imgLoadFailed: (src) => `Failed to load: ${src}`,
};

function fragmentToDiv(fragment: DocumentFragment | null): HTMLDivElement {
  expect(fragment).not.toBeNull();
  const div = document.createElement("div");
  div.appendChild(fragment!);
  return div;
}

describe("preparePreviewFragment", () => {
  it("batches and deduplicates local images, rewrites offscreen, and leaves remote/data/links untouched", async () => {
    const resolveAssets = vi.fn<ResolveAssetsFn>(async (_sessionId, hrefs) =>
      hrefs.map((href) => ({
        href,
        ok: true,
        url: `http://lmlocal.localhost/doc/${encodeURIComponent(href)}`,
      })),
    );

    const sanitizedHtml = [
      '<img src="figures/a.png" alt="a1">',
      '<img src="figures/a.png" alt="a2">',
      '<img src="./sub/b.png" alt="b">',
      '<img src="https://example.com/remote.png" alt="remote">',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="data">',
      '<a href="data/table.csv">table</a>',
    ].join("");

    const fragment = await preparePreviewFragment({
      sanitizedHtml,
      sessionId: "sess-1",
      filePath: "C:\\doc\\report.md",
      resolveAssets,
      messages,
    });

    expect(resolveAssets).toHaveBeenCalledTimes(1);
    expect(resolveAssets).toHaveBeenCalledWith("sess-1", ["figures/a.png", "./sub/b.png"]);

    const root = fragmentToDiv(fragment);
    const imgs = root.querySelectorAll("img");
    expect(imgs[0]?.getAttribute("src")).toBe("http://lmlocal.localhost/doc/figures%2Fa.png");
    expect(imgs[1]?.getAttribute("src")).toBe("http://lmlocal.localhost/doc/figures%2Fa.png");
    expect(imgs[2]?.getAttribute("src")).toBe("http://lmlocal.localhost/doc/.%2Fsub%2Fb.png");
    expect(imgs[3]?.getAttribute("src")).toBe("https://example.com/remote.png");
    expect(imgs[4]?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(root.querySelector("a")?.getAttribute("href")).toBe("data/table.csv");
  });

  it("resolves stashed local absolute image paths and removes data-lm-local-src", async () => {
    const localHref = "file:///C:/doc/pic.png";
    const resolvedUrl = "http://lmlocal.localhost/C%3A/doc/pic.png";
    const resolveAssets = vi.fn<ResolveAssetsFn>(async () => [
      { href: localHref, ok: true, url: resolvedUrl },
    ]);

    const fragment = await preparePreviewFragment({
      sanitizedHtml: `<img ${LOCAL_SRC_STASH_ATTR}="${localHref}" alt="local">`,
      sessionId: "sess-2",
      filePath: "C:\\doc\\note.md",
      resolveAssets,
      messages,
    });

    expect(resolveAssets).toHaveBeenCalledTimes(1);
    expect(resolveAssets).toHaveBeenCalledWith("sess-2", [localHref]);

    const img = fragmentToDiv(fragment).querySelector("img");
    expect(img?.getAttribute("src")).toBe(resolvedUrl);
    expect(img?.hasAttribute(LOCAL_SRC_STASH_ATTR)).toBe(false);
    expect(img?.getAttribute("data-original-src")).toBe(localHref);
  });

  it("renders missing, unauthorized, and unsaved fallback badges", async () => {
    const resolveAssets = vi.fn<ResolveAssetsFn>(async () => [
      { href: "missing.png", ok: false, errorCode: "FILE_NOT_FOUND", errorMessage: "not found" },
      {
        href: "../secret.png",
        ok: false,
        errorCode: "PATH_NOT_AUTHORIZED",
        errorMessage: "denied",
      },
    ]);

    const resolvedRoot = fragmentToDiv(
      await preparePreviewFragment({
        sanitizedHtml: '<img src="missing.png" alt="m"><img src="../secret.png" alt="s">',
        sessionId: "sess-3",
        filePath: "C:\\doc\\note.md",
        resolveAssets,
        messages,
      }),
    );

    const badges = resolvedRoot.querySelectorAll(".preview__img-fallback");
    expect(badges).toHaveLength(2);
    expect(badges[0]?.getAttribute("data-missing-reason")).toBe("missing");
    expect(badges[0]?.textContent).toContain("Missing image: missing.png");
    expect(badges[1]?.getAttribute("data-missing-reason")).toBe("unauthorized");
    expect(badges[1]?.textContent).toContain("Unauthorized image: ../secret.png");

    const unsavedResolve = vi.fn<ResolveAssetsFn>();
    const unsavedRoot = fragmentToDiv(
      await preparePreviewFragment({
        sanitizedHtml: '<img src="figures/unsaved.png" alt="u">',
        sessionId: "sess-3",
        filePath: null,
        resolveAssets: unsavedResolve,
        messages,
      }),
    );

    expect(unsavedResolve).not.toHaveBeenCalled();
    const unsavedBadge = unsavedRoot.querySelector(".preview__img-fallback");
    expect(unsavedBadge?.getAttribute("data-missing-reason")).toBe("unsaved");
    expect(unsavedBadge?.textContent).toContain("Save document to view: figures/unsaved.png");
  });

  it("returns null when cancelled after resolveAssets resolves", async () => {
    let cancelled = false;
    const resolveAssets = vi.fn<ResolveAssetsFn>(async (_sessionId, hrefs) => {
      cancelled = true;
      return hrefs.map((href) => ({
        href,
        ok: true,
        url: `http://lmlocal.localhost/doc/${href}`,
      }));
    });

    const fragment = await preparePreviewFragment({
      sanitizedHtml: '<img src="figures/a.png" alt="a">',
      sessionId: "sess-4",
      filePath: "C:\\doc\\note.md",
      resolveAssets,
      messages,
      isCancelled: () => cancelled,
    });

    expect(resolveAssets).toHaveBeenCalledTimes(1);
    expect(fragment).toBeNull();
  });

  it("triggers the load-failed fallback badge on runtime img error event", async () => {
    const resolveAssets = vi.fn<ResolveAssetsFn>(async () => [
      { href: "figures/broken.png", ok: true, url: "http://lmlocal.localhost/doc/broken.png" },
    ]);

    const root = fragmentToDiv(
      await preparePreviewFragment({
        sanitizedHtml: '<img src="figures/broken.png" alt="broken">',
        sessionId: "sess-5",
        filePath: "C:\\doc\\note.md",
        resolveAssets,
        messages,
      }),
    );

    const img = root.querySelector("img");
    expect(img).not.toBeNull();
    img?.dispatchEvent(new Event("error"));

    const fallback = root.querySelector(".preview__img-fallback");
    expect(fallback?.getAttribute("data-missing-reason")).toBe("failed");
    expect(fallback?.textContent).toContain("Failed to load: figures/broken.png");
    expect(img?.hasAttribute("src")).toBe(false);
  });
});
