import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hybridRoundtrip,
  normalizeMarkdown,
  findRawRegions,
  protectRawRegions,
  restoreRawRegions,
} from "../src/index.js";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

describe("normalizeMarkdown", () => {
  it("collapses blank lines and trims trailing spaces", () => {
    expect(normalizeMarkdown("a  \n\n\n\nb\n")).toBe("a\n\nb\n");
  });
});

describe("hybridRoundtrip golden fixtures", () => {
  const files = readdirSync(fixturesDir)
    .filter((f) => f.endsWith(".md"))
    .sort();

  it("has at least 100 fixtures", () => {
    expect(files.length).toBeGreaterThanOrEqual(100);
  });

  for (const file of files) {
    it(`roundtrips ${file}`, () => {
      const md = readFileSync(join(fixturesDir, file), "utf8");
      const result = hybridRoundtrip(md);
      if (!result.ok) {
        // Document known losses rather than silently rewriting user files.
        expect(result.risks.length).toBeGreaterThan(0);
      } else {
        expect(normalizeMarkdown(result.serialized)).toBe(normalizeMarkdown(md));
      }
    });
  }
});

describe("raw regions", () => {
  it("detects unknown fence languages as raw", () => {
    const md = "```plantuml\n@startuml\n@enduml\n```\n";
    const regions = findRawRegions(md);
    expect(regions.some((r) => r.kind === "fence")).toBe(true);
  });

  it("detects front matter", () => {
    const md = "---\ntitle: x\n---\n\n# Hi\n";
    const regions = findRawRegions(md);
    expect(regions.some((r) => r.kind === "front_matter")).toBe(true);
  });
});

describe("placeholder fence corruption (regression)", () => {
  // The original bug: the placeholder used a fixed ``` fence, so a slot whose
  // own content contains ``` terminated the placeholder early and the restored
  // document kept a stray fence / swallowed trailing prose.
  it("protect→restore is lossless for slots containing fences", () => {
    const md = "intro\n\n```plantuml\n@startuml\nA->B\n@enduml\n```\n\noutro";
    const { protectedMarkdown, slots } = protectRawRegions(md);
    const restored = restoreRawRegions(protectedMarkdown, slots);
    expect(normalizeMarkdown(restored)).toBe(normalizeMarkdown(md));
  });

  it("hybrid roundtrip succeeds for documents with plantuml fences", () => {
    const md = "intro\n\n```plantuml\n@startuml\nA->B\n@enduml\n```\n\noutro\n";
    const result = hybridRoundtrip(md);
    expect(result.ok).toBe(true);
    expect(normalizeMarkdown(result.serialized)).toBe(normalizeMarkdown(md));
  });

  it("uses a fence longer than any backtick run inside the slot", () => {
    const md = "````plantuml\n```\ninner\n```\n````";
    const { protectedMarkdown } = protectRawRegions(md);
    // The placeholder fence must be 5+ backticks so the inner ``` cannot close it.
    expect(/\n`{5,}litemark-raw-0/.test(protectedMarkdown)).toBe(true);
  });

  it("roundtrips slots containing four-backtick fences", () => {
    const md = "text\n\n````plantuml\n@startuml\n```\nweird\n```\n@enduml\n````\n\nmore";
    const result = hybridRoundtrip(md);
    expect(result.ok).toBe(true);
    expect(normalizeMarkdown(result.serialized)).toBe(normalizeMarkdown(md));
  });

  it("protect→restore handles multiple slots independently", () => {
    const md = "```aaa\nx\n```\n\nmiddle\n\n```bbb\ny\n```";
    const { protectedMarkdown, slots } = protectRawRegions(md);
    expect(slots).toHaveLength(2);
    expect(normalizeMarkdown(restoreRawRegions(protectedMarkdown, slots))).toBe(
      normalizeMarkdown(md),
    );
  });
});

describe("fence scanning CommonMark semantics", () => {
  it("accepts a closing fence longer than the opening one", () => {
    const md = "```plantuml\nA\n````";
    const regions = findRawRegions(md);
    expect(regions).toHaveLength(1);
    expect(regions[0].text).toBe("```plantuml\nA\n````");
  });

  it("treats an unclosed fence as running to end of document", () => {
    const md = "```plantuml\nA->B\nno close here";
    const regions = findRawRegions(md);
    expect(regions).toHaveLength(1);
    expect(regions[0].text).toBe("```plantuml\nA->B\nno close here");
  });

  it("allows backticks in tilde-fence info strings", () => {
    const md = "~~~plantuml `code`\nA\n~~~";
    const regions = findRawRegions(md);
    expect(regions).toHaveLength(1);
    expect(regions[0].language).toBe("plantuml");
  });

  it("does not treat a mismatched-char close as terminating", () => {
    // ``` opened, ~~~ cannot close it; the later ``` does.
    const md = "```plantuml\nA\n~~~\nB\n```";
    const regions = findRawRegions(md);
    expect(regions).toHaveLength(1);
    expect(regions[0].text).toBe("```plantuml\nA\n~~~\nB\n```");
  });
});
