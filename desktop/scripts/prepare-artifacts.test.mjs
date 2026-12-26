import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  WINDOWS_X64_TARGET,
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
  writeFile(path.join(outDir, "index.html"), "<!doctype html><html></html>");
  writeFile(path.join(outDir, "_next", "static", "chunks", "app.js"), "console.log('ok');");
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFile(path.join(outDir, rel), content);
  }
  return outDir;
}

test("stageFrontend copies frontend/out and clears stale staged files", (t) => {
  const repoRoot = makeTempRepo(t);
  writeValidFrontendExport(repoRoot, { "chat.html": "<html>chat</html>" });
  const stalePath = path.join(getStagedFrontendDir(repoRoot), "stale.txt");
  writeFile(stalePath, "old");

  const dest = stageFrontend({ repoRoot });
  assert.equal(dest, getStagedFrontendDir(repoRoot));
  assert.equal(fs.existsSync(stalePath), false);
  assert.equal(fs.existsSync(path.join(dest, "index.html")), true);
  assert.equal(fs.existsSync(path.join(dest, "chat.html")), true);
  assert.equal(fs.existsSync(path.join(dest, "_next", "static", "chunks", "app.js")), true);
});

test("validateFrontendExport rejects missing export, missing index, empty index, raw source, and node_modules", (t) => {
  const repoRoot = makeTempRepo(t);

  assert.throws(
    () => validateFrontendExport(path.join(repoRoot, "frontend", "out")),
    /Missing frontend export/,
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
  writeFile(built, "MZ-fake-binary-bytes");

  const dest = stageBackend({ repoRoot, targetTriple: WINDOWS_X64_TARGET });
  assert.equal(dest, resolveSidecarPath(repoRoot, WINDOWS_X64_TARGET));
  assert.equal(fs.readFileSync(dest, "utf8"), "MZ-fake-binary-bytes");
});

test("validateSidecarBinary rejects missing, empty, and directory paths", (t) => {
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

  writeFile(path.join(repoRoot, "dist", "assembly_backend.exe"), "MZ-bytes");
  stageBackend({ repoRoot });

  const result = verifyArtifacts({ repoRoot });
  assert.equal(result.stagedFrontend, getStagedFrontendDir(repoRoot));
  assert.equal(result.sidecarPath, resolveSidecarPath(repoRoot));
  assert.equal(result.sidecarBytes, 8);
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
