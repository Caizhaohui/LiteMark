/**
 * Regression tests for the 2026-08 bug-fix batch:
 * - dispatch error-code mapping (no e.name / message-text leaking)
 * - TOC level extraction from crossnote 0.9.31 data-level wrappers
 * - sidecar request params validation (rejects null / arrays)
 */
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/dispatch.js";
import { extractToc } from "../src/crossnote-adapter/toc.js";
import { isSidecarRequest } from "@litemark/shared-protocol";
import type { Handler } from "../src/dispatch.js";

const noHandlers = {} as Record<string, Handler>;

describe("dispatch error-code mapping (fix)", () => {
  it("does not leak TypeError as an error code", async () => {
    const res = await dispatch(
      { id: "1", method: "render", params: {} } as never,
      { ...noHandlers, render: async () => { throw new TypeError("Cannot read properties of null"); } } as never,
    );
    expect((res as { error: { code: string } }).error.code).toBe("RENDER_FAILED");
    expect((res as { error: { message: string } }).error.message).toContain("TypeError");
  });

  it("no longer guesses EXPORT_FAILED from message text on render", async () => {
    const res = await dispatch(
      { id: "2", method: "render", params: {} } as never,
      { ...noHandlers, render: async () => { throw new Error("failed to export html"); } } as never,
    );
    expect((res as { error: { code: string } }).error.code).toBe("RENDER_FAILED");
  });

  it("maps unexpected export-method failures to EXPORT_FAILED", async () => {
    const res = await dispatch(
      { id: "3", method: "exportHtml", params: {} } as never,
      { ...noHandlers, exportHtml: async () => { throw new Error("boom"); } } as never,
    );
    expect((res as { error: { code: string } }).error.code).toBe("EXPORT_FAILED");
  });

  it("still passes through Error.name when it is a known code", async () => {
    const e = new Error("no chrome");
    e.name = "BROWSER_NOT_FOUND";
    const res = await dispatch(
      { id: "4", method: "exportPdf", params: {} } as never,
      { ...noHandlers, exportPdf: async () => { throw e; } } as never,
    );
    expect((res as { error: { code: string } }).error.code).toBe("BROWSER_NOT_FOUND");
  });
});

describe("TOC level extraction (fix)", () => {
  it("reads levels from data-level wrappers (crossnote 0.9.31 shape)", () => {
    const html =
      '<div class="md-toc">' +
      '<details open class="md-toc-details"><summary class="md-toc-link-wrapper" data-level="0">  <a href="#h1" class="md-toc-link">H1</a></summary>' +
      '<div class="md-toc-link-wrapper" data-level="1">  <a href="#h2" class="md-toc-link">H2</a></div>' +
      '<div class="md-toc-link-wrapper" data-level="2">  <a href="#h3" class="md-toc-link">H3</a></div>' +
      "</details></div>";
    const toc = extractToc(html);
    expect(toc.map((t) => [t.level, t.id])).toEqual([
      [1, "h1"],
      [2, "h2"],
      [3, "h3"],
    ]);
  });

  it("falls back to level 1 for bare anchors", () => {
    const toc = extractToc('<ul><li><a href="#a">A</a></li></ul>');
    expect(toc).toEqual([{ level: 1, text: "A", id: "a" }]);
  });
});

describe("params validation (fix)", () => {
  it("rejects null and array params", () => {
    expect(isSidecarRequest({ id: "x", method: "ping", params: null })).toBe(false);
    expect(isSidecarRequest({ id: "x", method: "ping", params: [] })).toBe(false);
    expect(isSidecarRequest({ id: "x", method: "ping", params: {} })).toBe(true);
  });
});
