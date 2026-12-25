// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { LOCAL_SRC_STASH_ATTR, sanitizePreviewHtml } from "../src/services/sanitize";

function parseHtml(html: string): DocumentFragment {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  return tpl.content;
}

describe("sanitizePreviewHtml", () => {
  it("preserves relative image paths including CJK and percent-encoded paths", () => {
    const cases = [
      "figures/a.png",
      "./pic.png",
      "../assets/b.png",
      "figures/测试图片.png",
      "figures/%E6%B5%8B%E8%AF%95%20%E5%9B%BE%E7%89%87.png",
    ];

    for (const src of cases) {
      const clean = sanitizePreviewHtml(`<img src="${src}" alt="fig">`);
      const img = parseHtml(clean).querySelector("img");
      expect(img, `expected <img> for ${src}`).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(src);
      expect(img?.hasAttribute(LOCAL_SRC_STASH_ATTR)).toBe(false);
    }
  });

  it("preserves https, lmlocal.localhost, and lmlocal:// image URLs", () => {
    const cases = [
      "https://example.com/assets/diagram.png",
      "http://lmlocal.localhost/C%3A/a.png",
      "lmlocal://localhost/a.png",
    ];

    for (const src of cases) {
      const clean = sanitizePreviewHtml(`<img src="${src}" alt="remote-or-local">`);
      const img = parseHtml(clean).querySelector("img");
      expect(img?.getAttribute("src")).toBe(src);
    }
  });

  it("preserves raster base64 data URIs on <img> src", () => {
    const cases = [
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
    ];

    for (const src of cases) {
      const clean = sanitizePreviewHtml(`<img src="${src}" alt="inline">`);
      const img = parseHtml(clean).querySelector("img");
      expect(img?.getAttribute("src")).toBe(src);
    }
  });

  it("strips dangerous data URIs on <img> and all data URIs on <a> href", () => {
    const svgClean = sanitizePreviewHtml(
      '<img src="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+" alt="svg">',
    );
    expect(parseHtml(svgClean).querySelector("img")?.hasAttribute("src")).toBe(false);

    const htmlDataClean = sanitizePreviewHtml(
      '<img src="data:text/html,<script>alert(1)</script>" alt="html">',
    );
    expect(parseHtml(htmlDataClean).querySelector("img")?.hasAttribute("src")).toBe(false);

    const linkDataClean = sanitizePreviewHtml(
      '<a href="data:image/png;base64,iVBORw0KGgo=">download</a>',
    );
    expect(parseHtml(linkDataClean).querySelector("a")?.hasAttribute("href")).toBe(false);
  });

  it("moves file:/// and Windows drive-letter image src into data-lm-local-src", () => {
    const fileUrl = "file:///C:/Users/demo/pic.png";
    const fileClean = sanitizePreviewHtml(`<img src="${fileUrl}" alt="local">`);
    const fileImg = parseHtml(fileClean).querySelector("img");
    expect(fileImg?.hasAttribute("src")).toBe(false);
    expect(fileImg?.getAttribute(LOCAL_SRC_STASH_ATTR)).toBe(fileUrl);

    const winPath = "C:\\Users\\demo\\pic.png";
    const winClean = sanitizePreviewHtml(`<img src="${winPath}" alt="win">`);
    const winImg = parseHtml(winClean).querySelector("img");
    expect(winImg?.hasAttribute("src")).toBe(false);
    expect(winImg?.getAttribute(LOCAL_SRC_STASH_ATTR)).toBe(winPath);
  });

  it("strips forged data-lm-local-src on non-image tags or with javascript: payload", () => {
    const divClean = sanitizePreviewHtml(
      '<div data-lm-local-src="file:///C:/a.png">hello</div>',
    );
    expect(divClean).toBe("<div>hello</div>");
    expect(parseHtml(divClean).querySelector("div")?.hasAttribute(LOCAL_SRC_STASH_ATTR)).toBe(
      false,
    );

    const jsStashClean = sanitizePreviewHtml(
      '<img data-lm-local-src="javascript:alert(1)" alt="bad">',
    );
    expect(parseHtml(jsStashClean).querySelector("img")?.hasAttribute(LOCAL_SRC_STASH_ATTR)).toBe(
      false,
    );
  });

  it("strips scripts, inline event handlers, javascript: links, and CSS url()", () => {
    const dirty = [
      "<script>window.__pwned = true;</script>",
      '<img src="figures/ok.png" onerror="alert(1)" alt="x">',
      '<a href="javascript:alert(1)">click</a>',
      '<p style="background:url(https://evil.example/track.png)">text</p>',
    ].join("");

    const clean = sanitizePreviewHtml(dirty);
    const root = parseHtml(clean);

    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")?.hasAttribute("onerror")).toBe(false);
    expect(root.querySelector("a")?.hasAttribute("href")).toBe(false);
    expect(root.querySelector("p")?.hasAttribute("style")).toBe(false);
  });
});
