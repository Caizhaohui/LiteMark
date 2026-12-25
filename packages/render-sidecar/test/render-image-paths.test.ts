/**
 * Regression test: local images in the preview.
 *
 * The preview render MUST emit RELATIVE resource references. With
 * useRelativeFilePath:false, crossnote rewrites `figures/x.png` to absolute
 * `file:///` URLs — which the frontend DOMPurify URI whitelist strips from
 * src before PreviewPane's rewriteLocalAssets can convert them to the
 * authorized lmlocal:// protocol. Local images then never render (broken in
 * every release since v2.0.0; observed on a user report with relative PNG
 * figures).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMarkdownText } from "../src/crossnote-adapter/render.js";
import { clearNotebookCache } from "../src/crossnote-adapter/notebook-pool.js";

let tempNotebook: string | null = null;

afterEach(() => {
  clearNotebookCache();
  if (tempNotebook) {
    rmSync(tempNotebook, { recursive: true, force: true });
    tempNotebook = null;
  }
});

describe("renderMarkdownText keeps image references relative (fix)", () => {
  it("does not rewrite relative image src to file:/// URLs", async () => {
    tempNotebook = mkdtempSync(join(tmpdir(), "litemark-img-test-"));
    const { html } = await renderMarkdownText({
      markdown: "![fig](figures/variant_counts.png)\n\n[link](data/table.tsv)\n",
      logicalFilePath: join(tempNotebook, "report.md"),
      notebookPath: tempNotebook,
    });

    expect(html).toContain('<img src="figures/variant_counts.png"');
    // The bug: crossnote emitted file:///C:\...\figures\variant_counts.png,
    // which DOMPurify then stripped entirely (img lost its src attribute).
    expect(html).not.toMatch(/<img[^>]+src="file:/i);
  }, 60_000);

  it("keeps relative links relative for the lmlocal rewriter", async () => {
    tempNotebook = mkdtempSync(join(tmpdir(), "litemark-img-test-"));
    const { html } = await renderMarkdownText({
      markdown: "[table](../04_comparison/four_strains.csv)\n",
      logicalFilePath: join(tempNotebook, "report.md"),
      notebookPath: tempNotebook,
    });

    expect(html).toContain('href="../04_comparison/four_strains.csv"');
    expect(html).not.toMatch(/<a[^>]+href="file:/i);
  }, 60_000);

  it("keeps images with spaces and Chinese characters relative without file:/// URLs", async () => {
    tempNotebook = mkdtempSync(join(tmpdir(), "litemark-img-test-"));
    const { html } = await renderMarkdownText({
      markdown: "![图](<figures/测试 图片.png>)\n",
      logicalFilePath: join(tempNotebook, "report.md"),
      notebookPath: tempNotebook,
    });

    expect(html).toMatch(/<img[^>]+src="figures\/(?:测试 图片|%E6%B5%8B%E8%AF%95%20%E5%9B%BE%E7%89%87)\.png"/);
    expect(html).not.toMatch(/<img[^>]+src="file:/i);
  }, 60_000);
});
