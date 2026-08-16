/**
 * Detect constructs that hybrid mode should preserve as raw source cards
 * rather than structured ProseMirror nodes (M4 §7.2).
 *
 * Policy: known GFM/common structures go through the hybrid editor; fenced
 * blocks with special languages (mermaid, plantuml, graphviz, …), MPE
 * directives, and raw HTML blocks stay as raw_markdown_block so bytes are
 * never silently rewritten.
 */

export interface RawRegion {
  /** Inclusive start offset in the original string. */
  start: number;
  /** Exclusive end offset. */
  end: number;
  kind: "fence" | "html" | "directive" | "front_matter";
  language?: string;
  text: string;
}

/** Fences that hybrid keeps as structured code_block (editable) not raw. */
const STRUCTURED_CODE_LANGS = new Set([
  "",
  "text",
  "plain",
  "md",
  "markdown",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "css",
  "scss",
  "bash",
  "sh",
  "shell",
  "powershell",
  "ps1",
  "python",
  "py",
  "rust",
  "rs",
  "go",
  "java",
  "c",
  "cpp",
  "csharp",
  "cs",
  "js",
  "javascript",
  "ts",
  "typescript",
  "sql",
  "ruby",
  "rb",
  "php",
  "swift",
  "kotlin",
  "mermaid", // mermaid: hybrid shows as special card but content preserved
]);

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^([ \t]{0,3})(`{3,}|~{3,})[ \t]*$/;
const HTML_BLOCK_RE = new RegExp(
  "^[ \\t]{0,3}<(?:script|style|pre|div|iframe|object|embed|table|details|section|article)(?:\\s|>)[\\s\\S]*?<\\/[a-zA-Z]+>[ \\t]*$",
  "gim",
);
const DIRECTIVE_RE = /^[ \t]{0,3}@import\b.*$/gm;
const FRONT_MATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/;

/**
 * Scan fenced code blocks with CommonMark semantics: the closing fence may be
 * LONGER than the opening one, tilde-fence info strings may contain backticks,
 * and an unclosed fence runs to the end of the document. (The previous
 * exact-length backreference regex missed all three cases, leaving such blocks
 * unprotected.)
 */
function findFenceRegions(markdown: string): RawRegion[] {
  const regions: RawRegion[] = [];
  const lines = markdown.split("\n");
  // Line-start offsets so regions can be expressed as string slices.
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const total = markdown.length;

  let i = 0;
  while (i < lines.length) {
    const open = FENCE_OPEN_RE.exec(lines[i]);
    if (!open) {
      i++;
      continue;
    }
    const marker = open[2][0];
    const openLen = open[2].length;
    // Backtick fences: info string may not contain backticks (CommonMark §4.5).
    if (marker === "`" && open[3].includes("`")) {
      i++;
      continue;
    }
    const lang = open[3].trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const close = FENCE_CLOSE_RE.exec(lines[j]);
      if (close && close[2][0] === marker && close[2].length >= openLen) {
        closeIdx = j;
        break;
      }
    }
    // Unclosed fence: runs to end of document.
    const endLine = closeIdx === -1 ? lines.length - 1 : closeIdx;
    const start = starts[i];
    // End offset: after the closing fence line (or at document end).
    const end =
      closeIdx === -1
        ? total
        : Math.min(total, starts[closeIdx] + lines[closeIdx].length);
    regions.push({ start, end, kind: "fence", language: lang, text: markdown.slice(start, end) });
    i = endLine + 1;
  }
  return regions;
}

/**
 * Find regions that must survive hybrid mode as raw source.
 * For M4, mermaid/math fences are treated as "preserve language" code blocks
 * (structured), while HTML blocks and @import directives become raw cards.
 */
export function findRawRegions(markdown: string): RawRegion[] {
  const regions: RawRegion[] = [];

  const fm = FRONT_MATTER_RE.exec(markdown);
  if (fm && fm.index === 0) {
    regions.push({
      start: 0,
      end: fm[0].length,
      kind: "front_matter",
      text: fm[0],
    });
  }

  for (const m of findFenceRegions(markdown)) {
    const lang = m.language ?? "";
    // Unknown or special-language fences stay raw so their bytes are never
    // rewritten by a structured editor (overlap-skipped by the caller).
    if (lang && !STRUCTURED_CODE_LANGS.has(lang)) {
      regions.push(m);
    }
  }

  HTML_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_BLOCK_RE.exec(markdown)) !== null) {
    regions.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: "html",
      text: m[0],
    });
  }

  DIRECTIVE_RE.lastIndex = 0;
  while ((m = DIRECTIVE_RE.exec(markdown)) !== null) {
    regions.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: "directive",
      text: m[0],
    });
  }

  regions.sort((a, b) => a.start - b.start);
  return regions;
}

/** Longest run of backticks anywhere in `text` (0 when none). */
function longestBacktickRun(text: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x60) {
      cur++;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

/**
 * Protect raw regions with placeholders so a hybrid serializer cannot rewrite
 * their bytes. Returns protected markdown + restore map.
 *
 * The placeholder fence is deliberately LONGER than any backtick run inside
 * the slot (and than the previous placeholder's, so restore can disambiguate):
 * a fixed ``` fence lets the slot's own inner fences terminate the placeholder
 * early, corrupting the document on restore.
 */
export function protectRawRegions(markdown: string): {
  protectedMarkdown: string;
  slots: string[];
} {
  const regions = findRawRegions(markdown);
  if (regions.length === 0) {
    return { protectedMarkdown: markdown, slots: [] };
  }
  const slots: string[] = [];
  let out = "";
  let cursor = 0;
  for (const r of regions) {
    if (r.start < cursor) continue; // overlap skip
    out += markdown.slice(cursor, r.start);
    const idx = slots.length;
    slots.push(r.text);
    const fence = "`".repeat(Math.max(3, longestBacktickRun(r.text) + 1));
    out += `\n\n${fence}litemark-raw-${idx}\n${r.text}\n${fence}\n\n`;
    cursor = r.end;
  }
  out += markdown.slice(cursor);
  return { protectedMarkdown: out, slots };
}

/**
 * Restore placeholders after hybrid serialize.
 *
 * Implemented with a scanner rather than a single regex: the closing fence is
 * the first subsequent line consisting only of the SAME fence character with
 * length >= the opening run (CommonMark semantics; the serializer is free to
 * re-emit the block with a different-but-valid fence length, and may even
 * switch to `~~~` when the content makes backticks unsafe). No line inside a
 * slot can match, because `protectRawRegions` always opens longer than any
 * run in the slot.
 */
export function restoreRawRegions(markdown: string, slots: string[]): string {
  const openRe = /(^|\n)([`~]{3,})litemark-raw-(\d+)[ \t]*\n/g;
  let out = "";
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(markdown)) !== null) {
    const idx = Number(m[3]);
    if (!Number.isInteger(idx) || idx < 0 || idx >= slots.length) continue;
    const fenceChar = m[2][0];
    const openLen = m[2].length;
    const bodyStart = m.index + m[0].length;
    const closeEnd = findFenceCloseEnd(markdown, bodyStart, fenceChar, openLen);
    if (closeEnd === -1) continue; // incomplete placeholder — leave untouched
    // Keep the newline that preceded the opening fence, replace the fenced
    // block (open line through close line) with the original slot bytes.
    out += markdown.slice(cursor, m.index + m[1].length);
    out += slots[idx];
    cursor = closeEnd;
  }
  out += markdown.slice(cursor);
  return out;
}

/**
 * End offset of the first line at/after `from` that consists solely of
 * `fenceChar` repeated >= `minLen` times (plus optional spaces/CR), or -1.
 */
function findFenceCloseEnd(
  text: string,
  from: number,
  fenceChar: string,
  minLen: number,
): number {
  let lineStart = from;
  while (lineStart < text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    let p = lineStart;
    while (p < lineEnd && text[p] === fenceChar) p++;
    const run = p - lineStart;
    let restBlank = true;
    for (let q = p; q < lineEnd; q++) {
      const c = text[q];
      if (c !== " " && c !== "\t" && c !== "\r") {
        restBlank = false;
        break;
      }
    }
    if (run >= Math.max(3, minLen) && restBlank) return lineEnd;
    lineStart = lineEnd + 1;
  }
  return -1;
}
