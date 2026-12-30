import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WINDOWS_X64_TARGET,
  buildBackend,
  buildFrontend,
  checkBackend,
  getStagedFrontendDir,
  parseArgs,
  resolveSidecarPath,
  stageBackend,
  stageFrontend,
  validateFrontendExport,
  validateSidecarBinary,
  validateTauriConfig,
  verifyArtifacts,
} from "./prepare-artifacts.mjs";

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assembly-desktop-artifacts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content = "ok") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function makeFakePe({ machine = 0x8664, eLfanew = 0x80, peSignature = "PE\0\0" } = {}) {
  const buf = Buffer.alloc(Math.max(eLfanew + 8, 0x90));
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(eLfanew, 0x3c);
  if (peSignature !== null && eLfanew + 4 <= buf.length) {
    buf.write(peSignature, eLfanew, "latin1");
  }
  if (eLfanew + 6 <= buf.length) {
    buf.writeUInt16LE(machine, eLfanew + 4);
  }
  return buf;
}

function writeValidTauriConfig(repoRoot, overrides = {}) {
  const conf = {
    build: { frontendDist: "../dist", ...overrides.build },
    bundle: {
      externalBin: ["binaries/backend"],
      createUpdaterArtifacts: false,
      ...overrides.bundle,
    },
  };
  writeFile(
    path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json"),
    JSON.stringify(conf, null, 2),
  );
  return conf;
}

function writeValidFrontendExport(repoRoot, extraFiles = {}) {
  const outDir = path.join(repoRoot, "frontend", "out");
  writeFile(
    path.join(outDir, "index.html"),
    '<!doctype html><html><head><script src="/_next/static/chunks/app.js"></script><script id="_R_">globalThis.test=1;</script><script type="application/ld+json">{"@type":"WebSite"}</script></head><body></body></html>',
  );
  writeFile(path.join(outDir, "_next", "static", "chunks", "app.js"), "console.log('ok');");
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFile(path.join(outDir, rel), content);
  }
  return outDir;
}

test("stageFrontend copies frontend/out to desktop/public, externalizes inline scripts, and clears stale files", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, {
    "chat.html": '<html><script type="module">globalThis.chat=1;</script>chat</html>',
  });
  const stalePath = path.join(getStagedFrontendDir(repoRoot), "stale.txt");
  writeFile(stalePath, "old");

  const dest = stageFrontend({ repoRoot });
  assert.equal(dest, getStagedFrontendDir(repoRoot));
  assert.equal(fs.existsSync(stalePath), false);
  const stagedHtml = fs.readFileSync(path.join(dest, "index.html"), "utf8");
  const inlineMatch = stagedHtml.match(/<script id="_R_" src="(\/_next\/static\/desktop-inline-[a-f0-9]{16}\.js)"><\/script>/);
  assert.ok(inlineMatch, "expected rewritten externalized inline script tag");
  const extractedPath = path.join(dest, inlineMatch[1].replace(/^\/+/, ""));
  assert.equal(fs.readFileSync(extractedPath, "utf8"), "globalThis.test=1;");
  assert.match(stagedHtml, /<script type="application\/ld\+json">\{"@type":"WebSite"\}<\/script>/);
  assert.match(
    fs.readFileSync(path.join(dest, "chat.html"), "utf8"),
    /<script type="module" src="\/_next\/static\/desktop-inline-[a-f0-9]{16}\.js"><\/script>/,
  );
  assert.equal(fs.existsSync(path.join(dest, "_next", "static", "chunks", "app.js")), true);
});

test("stageFrontend ignores data-src attributes and externalizes scripts with data-src", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, {
    "data-attr.html":
      '<html><head><script data-src="/fake.js">window.__x=1;</script></head><body><img data-src="/missing.png" src="/_next/static/chunks/app.js"></body></html>',
  });
  const dest = stageFrontend({ repoRoot });
  const html = fs.readFileSync(path.join(dest, "data-attr.html"), "utf8");
  const match = html.match(/src="(\/_next\/static\/desktop-inline-[a-f0-9]{16}\.js)"/);
  assert.ok(match, "script with only data-src must still be externalized");
  assert.equal(fs.readFileSync(path.join(dest, match[1].replace(/^\/+/, "")), "utf8"), "window.__x=1;");
});

test("stageFrontend ignores attribute-like text inside quoted values", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, {
    "quoted.html":
      '<html><head><script data-x=" src=1">window.q1=1;</script><script data-x=" type=\'application/ld+json\'">window.q2=2;</script><script data-x="foo" src="/_next/static/chunks/app.js"></script></head><body><img alt=" src=\'/missing.png\'" src="/_next/static/chunks/app.js"></body></html>',
  });
  const dest = stageFrontend({ repoRoot });
  const html = fs.readFileSync(path.join(dest, "quoted.html"), "utf8");
  const matches = [...html.matchAll(/<script data-x="[^"]*" src="(\/_next\/static\/desktop-inline-[a-f0-9]{16}\.js)"><\/script>/g)];
  assert.equal(matches.length, 2, "both inline scripts with quoted fake attrs must be externalized");
  assert.equal(fs.readFileSync(path.join(dest, matches[0][1].replace(/^\/+/, "")), "utf8"), "window.q1=1;");
  assert.equal(fs.readFileSync(path.join(dest, matches[1][1].replace(/^\/+/, "")), "utf8"), "window.q2=2;");
  assert.match(html, /<script data-x="foo" src="\/_next\/static\/chunks\/app\.js"><\/script>/);

  // Reversing the attributes must still catch the missing real src.
  writeValidFrontendExport(repoRoot, {
    "quoted-missing.html":
      '<html><body><img src="/missing.png" alt=" src=\'/_next/static/chunks/app.js\'"></body></html>',
  });
  assert.throws(() => stageFrontend({ repoRoot }), /missing\.png/);
});

test("stageFrontend keeps a quoted > inside attribute values", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, {
    "gt.html":
      '<html><head><script data-label="a > b">window.g1=1;</script><script data-x=it\'s>window.g2=2;</script></head><body><img alt="a > b" src="/_next/static/chunks/app.js"></body></html>',
  });
  const dest = stageFrontend({ repoRoot });
  const html = fs.readFileSync(path.join(dest, "gt.html"), "utf8");
  const scripts = [...html.matchAll(/<script (data-label="a > b"|data-x=it's) src="(\/_next\/static\/desktop-inline-[a-f0-9]{16}\.js)"><\/script>/g)];
  assert.deepEqual(
    scripts.map((match) => fs.readFileSync(path.join(dest, match[2].replace(/^\/+/, "")), "utf8")),
    ["window.g1=1;", "window.g2=2;"],
  );

  writeValidFrontendExport(repoRoot, {
    "gt-missing.html": '<html><body><img alt="a > b" src="/missing.png"></body></html>',
  });
  assert.throws(() => stageFrontend({ repoRoot }), /missing\.png/);
});

test("stageFrontend decodes character references in asset paths", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, {
    "images/r&d.png": "png",
    "refs.html": '<html><body><img src="/images/r&amp;d.png"><img src="/images/r&#38;d.png"><img src="/images/r&#x26;d.png"></body></html>',
  });
  assert.ok(fs.existsSync(path.join(stageFrontend({ repoRoot }), "images", "r&d.png")));

  writeValidFrontendExport(repoRoot, {
    "refs-missing.html": '<html><body><img src="/images/missing&amp;.png"></body></html>',
  });
  assert.throws(() => stageFrontend({ repoRoot }), /missing&/);
});

test("buildFrontend removes stale exported and staged outputs before prerequisite checks", (t) => {
  const repoRoot = makeTempRepo(t);
  const exportDir = writeValidFrontendExport(repoRoot);
  const stagedIndex = path.join(getStagedFrontendDir(repoRoot), "index.html");
  writeFile(stagedIndex, "<html>stale</html>");

  assert.throws(() => buildFrontend({ repoRoot }), /Missing frontend dependencies/);
  assert.equal(fs.existsSync(getStagedFrontendDir(repoRoot)), false);
  assert.equal(fs.existsSync(exportDir), false);
});

test("buildFrontend removes the partial export when the build fails", (t) => {
  const repoRoot = makeTempRepo(t);
  const exportDir = path.join(repoRoot, "frontend", "out");
  const attemptedPath = path.join(repoRoot, "frontend", "build-ran");
  const exitCodePath = path.join(repoRoot, "frontend", "exit-code");
  fs.mkdirSync(path.join(repoRoot, "frontend", "node_modules"), { recursive: true });

  // A stand-in npm that writes an export with every required file, then exits with the given code.
  const fakeNpm = path.join(repoRoot, "fake-npm.cjs");
  writeFile(
    fakeNpm,
    [
      "const fs = require('node:fs');",
      "fs.mkdirSync('out/_next', { recursive: true });",
      "fs.writeFileSync('out/_next/app.js', 'ok');",
      "fs.writeFileSync('out/index.html', '<html></html>');",
      "const { NEXT_PUBLIC_ASSEMBLY_LOCAL: local, NEXT_PUBLIC_APP_MODE: mode } = process.env;",
      "fs.writeFileSync('build-ran', JSON.stringify({ args: process.argv.slice(2), local, mode }));",
      "process.exit(Number(fs.readFileSync('exit-code', 'utf8')));",
    ].join("\n"),
  );
  const previousNpm = process.env.npm_execpath;
  process.env.npm_execpath = fakeNpm;
  t.after(() => {
    if (previousNpm === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = previousNpm;
  });

  writeFile(exitCodePath, "3");
  assert.throws(() => buildFrontend({ repoRoot }), /failed with exit code 3/);
  assert.equal(fs.existsSync(attemptedPath), true);
  assert.equal(fs.existsSync(exportDir), false);
  assert.throws(() => stageFrontend({ repoRoot }), /Missing Next\.js static export/);

  // The same export is staged when the build succeeds.
  writeFile(exitCodePath, "0");
  assert.equal(buildFrontend({ repoRoot }), getStagedFrontendDir(repoRoot));
  assert.equal(fs.existsSync(path.join(exportDir, "index.html")), true);
  // Without these flags the export would be the web app, which stores keys in the browser profile.
  assert.deepEqual(JSON.parse(fs.readFileSync(attemptedPath, "utf8")), {
    args: ["run", "build"],
    local: "true",
    mode: "desktop",
  });
});

test("buildBackend removes stale built and staged outputs before prerequisite checks", (t) => {
  const repoRoot = makeTempRepo(t);
  const builtPath = path.join(repoRoot, "dist", "assembly_backend.exe");
  const sidecarPath = resolveSidecarPath(repoRoot, WINDOWS_X64_TARGET);
  const fakePe = makeFakePe();
  writeFile(builtPath, fakePe);
  writeFile(sidecarPath, fakePe);

  assert.throws(() => buildBackend({ repoRoot }), /Missing PyInstaller spec/);
  assert.equal(fs.existsSync(builtPath), false);
  assert.equal(fs.existsSync(sidecarPath), false);
});

test("buildBackend removes partial output when PyInstaller fails", (t) => {
  const repoRoot = makeTempRepo(t);
  const builtPath = path.join(repoRoot, "dist", "assembly_backend.exe");
  const attemptedPath = path.join(repoRoot, "pyinstaller-ran");
  writeFile(path.join(repoRoot, "assembly_backend.spec"));
  writeFile(path.join(repoRoot, "partial.exe"), makeFakePe());

  // A stand-in PyInstaller that leaves an executable with a valid header behind, then fails.
  const fakeModules = path.join(repoRoot, "fake-modules");
  writeFile(path.join(fakeModules, "PyInstaller", "__init__.py"), "");
  writeFile(
    path.join(fakeModules, "PyInstaller", "__main__.py"),
    [
      "import os, shutil, sys",
      "if '--version' in sys.argv:",
      "    sys.exit(0)",
      "os.makedirs('dist', exist_ok=True)",
      "shutil.copyfile('partial.exe', os.path.join('dist', 'assembly_backend.exe'))",
      "open('pyinstaller-ran', 'w').close()",
      "sys.exit(3)",
    ].join("\n"),
  );
  const previousPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = fakeModules;
  t.after(() => {
    if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = previousPythonPath;
  });

  assert.throws(() => buildBackend({ repoRoot }), /failed with exit code 3/);
  assert.equal(fs.existsSync(attemptedPath), true);
  assert.equal(fs.existsSync(builtPath), false);
  assert.throws(() => stageBackend({ repoRoot }), /Missing PyInstaller backend executable/);
});

test("stageFrontend invalidates previous staged output on validation or copy failure", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot);
  const dest = stageFrontend({ repoRoot });
  assert.equal(fs.existsSync(path.join(dest, "index.html")), true);

  // Invalid source export must still remove previously staged desktop/public.
  fs.rmSync(path.join(repoRoot, "frontend", "out"), { recursive: true, force: true });
  assert.throws(() => stageFrontend({ repoRoot }), /Missing Next\.js static export/);
  assert.equal(fs.existsSync(dest), false);

  // Post-copy missing asset failure must clean up partial desktop/public output.
  for (const [tag, missing] of [
    ['<link rel="stylesheet" href="/_next/static/missing.css">', /missing\.css/],
    ['<link rel="preload" href="/_next/static/missing.woff2">', /missing\.woff2/],
    ['<link rel="icon" href="/missing.ico">', /missing\.ico/],
    ['<script src="/_next/static/missing.js"></script>', /missing\.js/],
  ]) {
    writeValidFrontendExport(repoRoot, { "broken.html": `<html><head>${tag}</head></html>` });
    assert.throws(() => stageFrontend({ repoRoot }), missing);
    assert.equal(fs.existsSync(dest), false);
  }
});

test("validateFrontendExport rejects missing export, missing index, empty index, raw source, and node_modules", (t) => {
  const repoRoot = makeTempRepo(t);

  assert.throws(
    () => validateFrontendExport(path.join(repoRoot, "frontend", "out")),
    (error) => {
      assert.match(error.message, /Missing frontend export/);
      // Only build:frontend sets the desktop flags, so no other command may be suggested.
      assert.deepEqual(error.message.match(/npm run [\w:-]+/g), ["npm run build:frontend"]);
      return true;
    },
  );

  const missingIndex = path.join(repoRoot, "missing-index");
  fs.mkdirSync(missingIndex, { recursive: true });
  assert.throws(() => validateFrontendExport(missingIndex), /missing index\.html/);

  const emptyIndex = path.join(repoRoot, "empty-index");
  writeFile(path.join(emptyIndex, "index.html"), "");
  writeFile(path.join(emptyIndex, "_next", "a.js"), "x");
  assert.throws(() => validateFrontendExport(emptyIndex), /index\.html is empty/);

  const rawSource = path.join(repoRoot, "raw-source");
  writeFile(path.join(rawSource, "index.html"), "<html></html>");
  assert.throws(() => validateFrontendExport(rawSource), /missing _next\//);

  const emptyNext = path.join(repoRoot, "empty-next");
  writeFile(path.join(emptyNext, "index.html"), "<html></html>");
  fs.mkdirSync(path.join(emptyNext, "_next", "static"), { recursive: true });
  assert.throws(() => validateFrontendExport(emptyNext), /no generated asset files/);

  const withNodeModules = path.join(repoRoot, "with-nm");
  writeFile(path.join(withNodeModules, "index.html"), "<html></html>");
  writeFile(path.join(withNodeModules, "_next", "a.js"), "x");
  writeFile(path.join(withNodeModules, "node_modules", "pkg", "index.js"), "x");
  assert.throws(() => validateFrontendExport(withNodeModules), /node_modules/);
});

test("stageBackend places Windows sidecar with Tauri target-triple name", (t) => {
  const repoRoot = makeTempRepo(t);
  const built = path.join(repoRoot, "dist", "assembly_backend.exe");
  const fakePe = makeFakePe();
  writeFile(built, fakePe);

  const dest = stageBackend({ repoRoot, targetTriple: WINDOWS_X64_TARGET });
  assert.equal(dest, resolveSidecarPath(repoRoot, WINDOWS_X64_TARGET));
  assert.deepEqual(fs.readFileSync(dest), fakePe);

  // Invalid source binary must still remove previously staged sidecar.
  fs.rmSync(built, { force: true });
  assert.throws(() => stageBackend({ repoRoot, targetTriple: WINDOWS_X64_TARGET }), /Missing PyInstaller backend executable/);
  assert.equal(fs.existsSync(dest), false);
});

test("checkBackend names the build command until a valid sidecar is staged", (t) => {
  const repoRoot = makeTempRepo(t);
  assert.match(checkBackend({ repoRoot }), /npm run build:backend/);

  const sidecarPath = resolveSidecarPath(repoRoot, WINDOWS_X64_TARGET);
  writeFile(sidecarPath, "not an executable");
  assert.match(checkBackend({ repoRoot }), /npm run build:backend/);

  writeFile(sidecarPath, makeFakePe());
  assert.equal(checkBackend({ repoRoot }), null);
});

test("validateSidecarBinary rejects missing, empty, directory, non-PE, corrupt PE, and non-x64 binaries", (t) => {
  const repoRoot = makeTempRepo(t);

  assert.throws(
    () => validateSidecarBinary(path.join(repoRoot, "missing.exe")),
    /Missing backend sidecar binary/,
  );

  const empty = path.join(repoRoot, "empty.exe");
  writeFile(empty, "");
  assert.throws(() => validateSidecarBinary(empty), /empty \(0 bytes\)/);

  const dir = path.join(repoRoot, "dir.exe");
  fs.mkdirSync(dir, { recursive: true });
  assert.throws(() => validateSidecarBinary(dir), /regular file/);

  const tooSmall = path.join(repoRoot, "tiny.exe");
  writeFile(tooSmall, "MZ");
  assert.throws(() => validateSidecarBinary(tooSmall), /too small/);

  const notMz = path.join(repoRoot, "not-pe.exe");
  writeFile(notMz, Buffer.alloc(0x90, 0x41));
  assert.throws(() => validateSidecarBinary(notMz), /missing MZ signature/);

  const oobOffset = path.join(repoRoot, "oob.exe");
  const oobBuf = makeFakePe();
  oobBuf.writeUInt32LE(0xffff, 0x3c);
  writeFile(oobOffset, oobBuf);
  assert.throws(() => validateSidecarBinary(oobOffset), /out of bounds/);

  const badPeSig = path.join(repoRoot, "bad-sig.exe");
  writeFile(badPeSig, makeFakePe({ peSignature: "XX\0\0" }));
  assert.throws(() => validateSidecarBinary(badPeSig), /missing PE\\0\\0 signature/);

  const x86Pe = path.join(repoRoot, "x86.exe");
  writeFile(x86Pe, makeFakePe({ machine: 0x014c }));
  assert.throws(() => validateSidecarBinary(x86Pe), /unexpected PE machine type 0x14c/);

  const arm64Pe = path.join(repoRoot, "arm64.exe");
  writeFile(arm64Pe, makeFakePe({ machine: 0xaa64 }));
  assert.throws(() => validateSidecarBinary(arm64Pe), /unexpected PE machine type 0xaa64/);
});

test("validateTauriConfig rejects invalid frontendDist, externalBin, updater, and target triples", () => {
  const valid = {
    build: { frontendDist: "../dist" },
    bundle: { externalBin: ["binaries/backend"], createUpdaterArtifacts: false },
  };
  assert.doesNotThrow(() => validateTauriConfig({ tauriConf: valid }));

  assert.throws(
    () => validateTauriConfig({ tauriConf: { ...valid, build: { frontendDist: "../frontend/out" } } }),
    /frontendDist/,
  );
  assert.throws(
    () => validateTauriConfig({ tauriConf: { ...valid, bundle: { ...valid.bundle, externalBin: [] } } }),
    /externalBin/,
  );
  assert.throws(
    () => validateTauriConfig({ tauriConf: { ...valid, bundle: { ...valid.bundle, createUpdaterArtifacts: true } } }),
    /createUpdaterArtifacts/,
  );
  assert.throws(
    () => validateTauriConfig({ tauriConf: valid, targetTriple: "unknown-target-triple" }),
    /Unsupported sidecar target/,
  );
});

test("verifyArtifacts validates config and both staged artifacts together", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidTauriConfig(repoRoot);

  assert.throws(() => verifyArtifacts({ repoRoot }), /Missing staged desktop frontend/);

  writeValidFrontendExport(repoRoot);
  stageFrontend({ repoRoot });
  assert.throws(() => verifyArtifacts({ repoRoot }), /Missing staged backend sidecar/);

  const fakePe = makeFakePe();
  writeFile(path.join(repoRoot, "dist", "assembly_backend.exe"), fakePe);
  stageBackend({ repoRoot });

  const result = verifyArtifacts({ repoRoot });
  assert.equal(result.stagedFrontend, getStagedFrontendDir(repoRoot));
  assert.equal(result.sidecarPath, resolveSidecarPath(repoRoot));
  assert.equal(result.sidecarBytes, fakePe.length);

  const inlinePage = path.join(result.stagedFrontend, "inline.html");
  writeFile(inlinePage, "<html><script>globalThis.inline=1;</script></html>");
  assert.throws(() => verifyArtifacts({ repoRoot }), /inline executable <script>/);
  fs.rmSync(inlinePage);
  writeValidTauriConfig(repoRoot, { build: { frontendDist: "../frontend" } });
  assert.throws(() => verifyArtifacts({ repoRoot }), /frontendDist/);
});

test("parseArgs supports --target forms and rejects unknown flags", () => {
  assert.deepEqual(parseArgs(["verify"]), {
    command: "verify",
    targetTriple: WINDOWS_X64_TARGET,
  });
  assert.deepEqual(parseArgs(["build-backend", "--target", WINDOWS_X64_TARGET]), {
    command: "build-backend",
    targetTriple: WINDOWS_X64_TARGET,
  });
  assert.deepEqual(parseArgs(["build-backend", `--target=${WINDOWS_X64_TARGET}`]), {
    command: "build-backend",
    targetTriple: WINDOWS_X64_TARGET,
  });
  assert.throws(() => parseArgs(["build-backend", "--target"]), /Missing value/);
  assert.throws(() => parseArgs(["build-backend", "--bogus"]), /Unknown argument/);
});
