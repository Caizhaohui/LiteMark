/**
 * Prepare Tauri bundle resources for release.
 *
 * Produces a SELF-CONTAINED render sidecar so the NSIS installer works on
 * end-user machines that have neither Node.js nor a developer checkout:
 *
 *   resources/sidecar/          — compiled sidecar JS + production node_modules
 *                                 (crossnote, puppeteer-core, shared-protocol)
 *   resources/node/node.exe     — portable Node runtime
 *   resources/LICENSE, THIRD_PARTY_NOTICES.md, markdown-file.ico
 *
 * Why node_modules must ship: the sidecar dist is plain tsc output that imports
 * crossnote / puppeteer-core / @litemark/shared-platform at RUNTIME. In v2.1.1
 * the installer shipped only the compiled JS, so on any machine without a
 * LiteMark checkout the sidecar died at startup ("Cannot find package
 * 'crossnote'") or never spawned at all (no node.exe) — markdown preview was
 * broken in every installed copy. This script makes the bundle self-contained.
 *
 * Environment overrides:
 *   LITEMARK_NODE             — use this node.exe instead of process.execPath.
 *   LITEMARK_BUNDLE_NODE=0    — do not ship a Node runtime (system Node
 *                               required on the target machine; dev-only).
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const resources = join(root, "src-tauri", "resources");
const sidecarSrc = join(root, "packages", "render-sidecar", "dist");
const sidecarDst = join(resources, "sidecar");

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

/** rmSync with retry: Windows Defender / Search Indexer / the esbuild service
 * briefly lock freshly written trees (observed EPERM on node_modules; AV scans
 * of a 150+ MB tree can hold handles for well over a minute). */
function rmSyncRetry(p) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt === 7) throw e;
      const delayMs = Math.min(1000 * 2 ** attempt, 30000);
      console.warn(`[prepare-release] retrying removal of ${p} in ${delayMs}ms (${e.code})`);
      spawnSync(process.execPath, ["-e", `setTimeout(()=>{},${delayMs})`]);
    }
  }
}

function copyFile(src, dst) {
  ensureDir(dirname(dst));
  cpSync(src, dst);
  console.log(`[prepare-release] copied ${src} → ${dst}`);
}

function dirSizeMb(p) {
  let total = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else total += statSync(full).size;
    }
  };
  try {
    walk(p);
    return (total / (1024 * 1024)).toFixed(1);
  } catch {
    return "?";
  }
}

if (!existsSync(sidecarSrc)) {
  console.error(
    "[prepare-release] sidecar dist missing. Run: pnpm --filter @litemark/render-sidecar build",
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. Reset + copy the compiled sidecar JS.
// ---------------------------------------------------------------------------
rmSyncRetry(sidecarDst);
ensureDir(sidecarDst);
cpSync(sidecarSrc, sidecarDst, { recursive: true });
console.log(`[prepare-release] sidecar dist → ${sidecarDst}`);

// ---------------------------------------------------------------------------
// 2. Vendor @litemark/shared-protocol as plain JS.
//
// The workspace package's `main` points at TypeScript source (fine under the
// dev toolchain), but the shipped runtime must be plain JavaScript. It is a
// single dependency-free module, so a per-file transpile via the repo's
// typescript is sufficient and adds no bundler dependency.
// ---------------------------------------------------------------------------
const protocolSrcDir = join(root, "packages", "shared-protocol", "src");
const vendorDir = join(sidecarDst, "vendor", "shared-protocol");
if (!existsSync(join(protocolSrcDir, "index.ts"))) {
  console.error("[prepare-release] packages/shared-protocol/src/index.ts missing");
  process.exit(1);
}
const ts = (await import("typescript")).default;
ensureDir(join(vendorDir, "dist"));
for (const file of readdirSync(protocolSrcDir)) {
  if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue;
  const source = readFileSync(join(protocolSrcDir, file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: file,
  });
  writeFileSync(join(vendorDir, "dist", file.replace(/\.ts$/, ".js")), outputText);
}
const protocolVersion = JSON.parse(
  readFileSync(join(root, "packages", "shared-protocol", "package.json"), "utf8"),
).version;
writeFileSync(
  join(vendorDir, "package.json"),
  JSON.stringify(
    {
      name: "@litemark/shared-protocol",
      version: protocolVersion,
      private: true,
      type: "module",
      main: "./dist/index.js",
      exports: { ".": "./dist/index.js" },
    },
    null,
    2,
  ),
);
console.log(`[prepare-release] vendored @litemark/shared-protocol@${protocolVersion} (plain JS)`);

// ---------------------------------------------------------------------------
// 3. Production node_modules for the sidecar.
//
// Pin the EXACT versions resolved in the workspace lockfile so the shipped
// runtime is byte-identical to what CI tested. npm materializes real files (no
// pnpm symlink farm), which is what the NSIS bundler needs.
// ---------------------------------------------------------------------------
function resolvedVersion(pkg, fallbackSpec) {
  const installed = join(root, "packages", "render-sidecar", "node_modules", pkg, "package.json");
  if (existsSync(installed)) {
    return JSON.parse(readFileSync(installed, "utf8")).version;
  }
  console.warn(
    `[prepare-release] ${pkg} not installed in workspace; falling back to spec ${fallbackSpec}`,
  );
  return fallbackSpec;
}

const runtimeDeps = {
  crossnote: resolvedVersion("crossnote", "0.9.31"),
  "puppeteer-core": resolvedVersion("puppeteer-core", "^24.16.2"),
};

writeFileSync(
  join(sidecarDst, "package.json"),
  JSON.stringify(
    {
      name: "litemark-render-sidecar-runtime",
      private: true,
      type: "module",
      description: "Bundled runtime for the LiteMark render sidecar (installed copy).",
      dependencies: runtimeDeps,
    },
    null,
    2,
  ),
);

console.log(
  `[prepare-release] installing sidecar node_modules: ${Object.entries(runtimeDeps)
    .map(([k, v]) => `${k}@${v}`)
    .join(", ")}`,
);
// Run npm via its CLI entry on the building Node — no shell indirection (no
// DEP0190 arg-concatenation warning) and no PATH lookup for npm.cmd.
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const npmArgs = [
  "install",
  "--omit=dev",
  "--no-audit",
  "--no-fund",
  "--no-package-lock",
  "--loglevel=error",
];
const install = existsSync(npmCli)
  ? spawnSync(process.execPath, [npmCli, ...npmArgs], {
      cwd: sidecarDst,
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
    })
  : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
      cwd: sidecarDst,
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
      shell: true,
    });
if (install.error || install.status !== 0) {
  console.error(`[prepare-release] npm install failed (status ${install.status}): ${install.error?.message ?? ""}`);
  process.exit(1);
}

// The vendored protocol is copied AFTER npm install so npm never prunes it.
ensureDir(join(sidecarDst, "node_modules", "@litemark"));
rmSyncRetry(join(sidecarDst, "node_modules", "@litemark", "shared-protocol"));
cpSync(vendorDir, join(sidecarDst, "node_modules", "@litemark", "shared-protocol"), {
  recursive: true,
});

// Sanity checks: everything the sidecar imports at startup must be present.
for (const required of [
  "node_modules/crossnote/out/esm/index.mjs",
  "node_modules/crossnote/out/styles/preview.css",
  "node_modules/puppeteer-core/package.json",
  "node_modules/@litemark/shared-protocol/dist/index.js",
]) {
  if (!existsSync(join(sidecarDst, required))) {
    console.error(`[prepare-release] sanity check failed: ${required} missing`);
    process.exit(1);
  }
}
console.log(
  `[prepare-release] sidecar node_modules installed (${dirSizeMb(join(sidecarDst, "node_modules"))} MB)`,
);

// ---------------------------------------------------------------------------
// 3b. Prune unreachable packages.
//
// crossnote's package.json lists its full webview UI dependencies too
// (monaco-editor, mermaid, typescript, icon packs, …) — ~450 MB that the Node
// render bundle never touches. Compute the packages actually reachable from
// the sidecar's imports (static + dynamic) with an esbuild metafile pass and
// delete the rest. Packages that ARE reachable stay intact on disk, so
// crossnote's runtime asset lookups (out/styles via import.meta.url) keep
// working exactly as in development.
// ---------------------------------------------------------------------------
await pruneUnreachablePackages(sidecarDst);
console.log(
  `[prepare-release] sidecar node_modules pruned (${dirSizeMb(join(sidecarDst, "node_modules"))} MB)`,
);

/**
 * Bundle-analyze `crossnote` + `puppeteer-core` from the staged node_modules
 * and delete every package the graph cannot reach.
 */
async function pruneUnreachablePackages(sidecarDir) {
  const nmDir = join(sidecarDir, "node_modules");
  const esbuild = await loadEsbuild(root);

  // Synthetic entry mirroring the sidecar's own imports (dist/index.js and
  // handlers/import-export.ts): the packages the runtime actually loads.
  const entry = join(sidecarDir, "vendor", ".closure-entry.mjs");
  ensureDir(dirname(entry));
  writeFileSync(entry, `import "crossnote";\nimport "puppeteer-core";\n`);

  let metafile;
  try {
    const result = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      metafile: true,
      format: "esm",
      platform: "node",
      target: "node22",
      absWorkingDir: sidecarDir,
      logLevel: "silent",
      plugins: [
        {
          name: "ignore-url-imports",
          setup(build) {
            build.onResolve({ filter: /^https?:/ }, (args) => ({ external: true }));
          },
        },
      ],
    });
    metafile = result.metafile;
  } finally {
    // Terminate the persistent esbuild service child: it outlives the build
    // call and briefly holds handles into node_modules, which made the NEXT
    // run's cleanup fail with EPERM.
    if (typeof esbuild.stop === "function") esbuild.stop();
    rmSync(entry, { force: true });
  }

  // Always-keep: the entry packages themselves, the vendored protocol, sharp's
  // platform binaries (selected at runtime by os/arch, not by the bundler) and
  // npm metadata files.
  const keep = new Set([
    "crossnote",
    "puppeteer-core",
    "@litemark/shared-protocol",
    ".package-lock.json",
  ]);
  for (const input of Object.keys(metafile.inputs)) {
    const pkg = packageNameOfNodeModulesPath(input);
    if (pkg) keep.add(pkg);
  }
  keep.add("@img/sharp-win32-x64");
  keep.add("@img/sharp-libvips-win32-x64");

  // Optional try/catch requires that esbuild still traces eagerly:
  // - vm2's TypeScript support only serves executing TS code chunks, which
  //   LiteMark's safe config disables outright (enableScriptExecution: false).
  // - qiniu is crossnote's image-CDN upload SDK, reachable only from its own
  //   editor-UI upload API — a code path LiteMark never invokes.
  const drop = new Set(["typescript", "qiniu"]);
  for (const pkg of drop) keep.delete(pkg);

  let removedCount = 0;
  let removedBytes = 0;
  // `name` is the full package name ("@scope/pkg" or "pkg") used for the keep
  // check; the removal path must join only the entry's own name.
  const removeIfNotKept = (parentDir, name, pathName) => {
    if (keep.has(name)) return;
    const target = join(parentDir, pathName);
    removedBytes += treeBytes(target);
    rmSyncRetry(target);
    removedCount += 1;
  };
  for (const entry_ of readdirSync(nmDir, { withFileTypes: true })) {
    if (entry_.name.startsWith(".")) continue;
    if (entry_.name === ".bin") {
      rmSyncRetry(join(nmDir, ".bin"));
      continue;
    }
    if (entry_.name.startsWith("@")) {
      const scopeDir = join(nmDir, entry_.name);
      for (const scoped of readdirSync(scopeDir)) {
        removeIfNotKept(scopeDir, `${entry_.name}/${scoped}`, scoped);
      }
      try {
        rmdirSync(scopeDir);
      } catch {
        /* scope dir still has kept packages */
      }
    } else {
      removeIfNotKept(nmDir, entry_.name, entry_.name);
    }
  }
  console.log(
    `[prepare-release] pruned ${removedCount} unreachable packages (${(removedBytes / (1024 * 1024)).toFixed(1)} MB freed), kept ${keep.size}`,
  );
  // Every kept package must still be intact.
  for (const required of ["crossnote", "puppeteer-core", "@litemark/shared-protocol"]) {
    if (!existsSync(join(nmDir, ...required.split("/")))) {
      console.error(`[prepare-release] prune bug: ${required} was removed!`);
      process.exit(1);
    }
  }

  // crossnote ships ESM and CJS twins plus TypeScript declarations; the sidecar
  // imports crossnote through the ESM `exports` condition only, so the CJS twin
  // and the .d.ts tree never load. `out/webview` and `out/dependencies` DO
  // stay — crossnote fs-reads them at runtime for preview/export assets.
  rmSyncRetry(join(nmDir, "crossnote", "out", "cjs"));
  rmSyncRetry(join(nmDir, "crossnote", "out", "types"));
}

/** Parse "node_modules/<@scope/name>/rest" from a metafile input path. */
function packageNameOfNodeModulesPath(input) {
  const parts = input.split(/[\\/]/);
  const idx = parts.indexOf("node_modules");
  if (idx === -1 || idx + 1 >= parts.length) return null;
  const name = parts[idx + 1];
  if (name.startsWith("@") && idx + 2 < parts.length) {
    return `${name}/${parts[idx + 2]}`;
  }
  return name;
}

function treeBytes(p) {
  let total = 0;
  if (!existsSync(p)) return 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else total += statSync(full).size;
    }
  };
  try {
    walk(p);
  } catch {
    /* unreadable entries: size unknown */
  }
  return total;
}

/** Find esbuild in the workspace (vite dependency) without adding a root dep. */
async function loadEsbuild(rootDir) {
  const candidates = [
    join(rootDir, "node_modules", "esbuild"),
  ];
  const pnpmDir = join(rootDir, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    for (const d of readdirSync(pnpmDir)) {
      if (/^esbuild@\d/.test(d)) {
        candidates.unshift(join(pnpmDir, d, "node_modules", "esbuild"));
      }
    }
  }
  for (const dir of candidates) {
    const main = join(dir, "lib", "main.js");
    if (existsSync(main)) {
      return import(pathToFileURL(main).href);
    }
  }
  console.error("[prepare-release] esbuild not found (needed to prune node_modules)");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 4. Portable Node runtime (default ON so end users need no system Node).
// ---------------------------------------------------------------------------
const bundleNode = process.env.LITEMARK_BUNDLE_NODE !== "0";
if (bundleNode) {
  const nodeSrc = process.env.LITEMARK_NODE || process.execPath;
  if (existsSync(nodeSrc)) {
    const nodeDstDir = join(resources, "node");
    ensureDir(nodeDstDir);
    cpSync(nodeSrc, join(nodeDstDir, "node.exe"));
    console.log(`[prepare-release] bundled Node → ${join(nodeDstDir, "node.exe")}`);
  } else {
    console.warn(
      `[prepare-release] LITEMARK_NODE=${nodeSrc} not found; skipping Node bundle`,
    );
  }
} else {
  rmSyncRetry(join(resources, "node"));
  console.log("[prepare-release] LITEMARK_BUNDLE_NODE=0 — not bundling Node");
}

// ---------------------------------------------------------------------------
// 5. Licenses + operator README.
// ---------------------------------------------------------------------------
const license = join(root, "LICENSE");
const notices = join(root, "THIRD_PARTY_NOTICES.md");
if (existsSync(license)) copyFile(license, join(resources, "LICENSE"));
if (existsSync(notices)) copyFile(notices, join(resources, "THIRD_PARTY_NOTICES.md"));

writeFileSync(
  join(resources, "README-SIDECAR.txt"),
  readFileSync(join(root, "scripts", "SIDECAR-BUNDLE.txt"), "utf8"),
);

// ---------------------------------------------------------------------------
// 6. Smoke test: run the STAGED sidecar with the exact Node that ships in the
// bundle and render a document. This catches prune overreach (runtime loads
// static analysis cannot see) before a broken installer is ever produced.
// ---------------------------------------------------------------------------
const smokeNode = existsSync(join(resources, "node", "node.exe"))
  ? join(resources, "node", "node.exe")
  : process.execPath;
console.log(`[prepare-release] smoke test: node=${smokeNode}`);
const smokeOk = await smokeTestSidecar(join(sidecarDst, "index.js"), smokeNode);
if (!smokeOk) {
  console.error("[prepare-release] SMOKE TEST FAILED — refusing to produce a broken bundle");
  process.exit(1);
}

/** Ping + render through the staged sidecar; resolves true on success. */
async function smokeTestSidecar(entry, node) {
  const { spawn } = await import("node:child_process");
  const child = spawn(node, [entry], {
    cwd: process.env.TEMP || process.cwd(),
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let stderrTail = "";
  child.stdout.on("data", (d) => (out += d.toString()));
  child.stderr.on("data", (d) => (stderrTail = (stderrTail + d.toString()).slice(-2000)));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  send({ id: "smoke-ping", method: "ping", params: {} });
  send({
    id: "smoke-render",
    method: "render",
    params: {
      sessionId: "smoke",
      markdown: "# Smoke test\n\n**bold** and $a+b$ and |t|b|\n|-|-|\n|1|2|\n",
      revision: 1,
      options: { mathRenderer: "KaTeX", theme: "github-light.css" },
    },
  });
  const deadline = Date.now() + 60_000;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const lines = out
        .trim()
        .split("\n")
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      const pong = lines.find((l) => l.id === "smoke-ping");
      const render = lines.find((l) => l.id === "smoke-render");
      if (render) {
        const ok = render.ok === true && /<h1/.test(render.result?.html ?? "");
        if (!ok) {
          console.error(`[prepare-release] smoke render not ok: ${JSON.stringify(render).slice(0, 300)}`);
          return false;
        }
        console.log(
          `[prepare-release] smoke test OK (ping ${pong?.ok === true}, html ${render.result.html.length} chars)`,
        );
        return true;
      }
    }
    console.error(`[prepare-release] smoke test timed out. stderr tail:\n${stderrTail}`);
    return false;
  } finally {
    child.kill();
  }
}

console.log(`[prepare-release] resources total: ${dirSizeMb(resources)} MB`);
console.log("[prepare-release] done");
