import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_REPO_ROOT,
  WINDOWS_X64_TARGET,
  resolveSidecarPath,
  validateTauriConfig,
} from "./prepare-artifacts.mjs";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const tauriConf = JSON.parse(await read("../src-tauri/tauri.conf.json"));
const desktopPkg = JSON.parse(await read("../package.json"));
const cargoToml = await read("../src-tauri/Cargo.toml");
const indexHtml = await read("../splash.html");
const mainTs = await read("../src/main.ts");
const stylesCss = await read("../src/styles.css");
const libRs = await read("../src-tauri/src/lib.rs");
const desktopAuthRs = await read("../src-tauri/src/desktop_auth.rs");

function parseCsp(policy) {
  return Object.fromEntries(
    policy
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...values] = part.split(/\s+/);
        return [name, values];
      }),
  );
}

test("desktop identity uses Assembly branding instead of Tauri defaults", () => {
  assert.equal(tauriConf.productName, "Assembly");
  assert.equal(tauriConf.identifier, "com.anubhabdas.assembly");
  assert.equal(desktopPkg.name, "assembly-desktop");
  assert.match(cargoToml, /^name\s*=\s*"assembly-desktop"/m);
  assert.match(cargoToml, /^name\s*=\s*"assembly_desktop_lib"/m);

  const mainWindow = tauriConf.app?.windows?.[0];
  assert.ok(mainWindow, "main window must be configured");
  assert.equal(mainWindow.title, "Assembly");
  assert.equal(mainWindow.url, "splash.html");
  assert.ok(mainWindow.width >= 900 && mainWindow.height >= 600);
});

test("desktop CSP removes unsafe-inline and unsafe-eval while permitting local backend", () => {
  const csp = parseCsp(tauriConf.app?.security?.csp ?? "");
  assert.deepEqual(csp["default-src"], ["'none'"]);
  assert.deepEqual(csp["script-src"], ["'self'"]);
  assert.deepEqual(csp["style-src"], ["'self'"]);
  assert.deepEqual(csp["connect-src"], [
    "'self'",
    "http://127.0.0.1:*",
    "ws://127.0.0.1:*",
    "tauri:",
  ]);
  assert.deepEqual(csp["frame-src"], ["'none'"]);
  assert.deepEqual(csp["object-src"], ["'none'"]);
  assert.deepEqual(csp["frame-ancestors"], ["'none'"]);
});

test("desktop splash HTML and script avoid inline styles under style-src 'self'", () => {
  assert.doesNotMatch(indexHtml, /<style\b/i);
  assert.match(indexHtml, /<link\s+rel="stylesheet"\s+href="\/src\/styles\.css"/);
  assert.match(indexHtml, /<script\s+type="module"\s+src="\/src\/main\.ts"/);
  assert.doesNotMatch(mainTs, /\.style\./);
  assert.match(stylesCss, /\.is-hidden\s*\{/);
  assert.match(stylesCss, /#error\.is-visible/);
});

test("sidecar packaging matches Windows MSVC target triple and updater stays disabled", () => {
  validateTauriConfig({ tauriConf, targetTriple: WINDOWS_X64_TARGET });
  assert.deepEqual(tauriConf.bundle?.externalBin, ["binaries/backend"]);
  assert.match(
    desktopPkg.scripts?.["build:backend"] ?? "",
    /scripts\/prepare-artifacts\.mjs build-backend --target x86_64-pc-windows-msvc/,
  );
  assert.match(
    desktopPkg.scripts?.["build:frontend"] ?? "",
    /scripts\/prepare-artifacts\.mjs build-frontend/,
  );
  assert.match(
    desktopPkg.scripts?.["copy:frontend"] ?? "",
    /scripts\/prepare-artifacts\.mjs copy-frontend/,
  );
  assert.match(
    desktopPkg.scripts?.["verify:artifacts"] ?? "",
    /scripts\/prepare-artifacts\.mjs verify --target x86_64-pc-windows-msvc/,
  );
  assert.match(desktopPkg.scripts?.prebuild ?? "", /verify:artifacts/);
  assert.match(desktopPkg.scripts?.predev ?? "", /build:frontend.*check:backend/);
  assert.match(
    desktopPkg.scripts?.["check:backend"] ?? "",
    /scripts\/prepare-artifacts\.mjs check-backend --target x86_64-pc-windows-msvc/,
  );
  assert.equal(
    path.relative(DEFAULT_REPO_ROOT, resolveSidecarPath(DEFAULT_REPO_ROOT, WINDOWS_X64_TARGET)).replaceAll("\\", "/"),
    "desktop/src-tauri/binaries/backend-x86_64-pc-windows-msvc.exe",
  );
  assert.equal(tauriConf.bundle?.createUpdaterArtifacts, false);
  assert.doesNotMatch(cargoToml, /tauri-plugin-updater/);
  assert.equal(desktopPkg.dependencies?.["@tauri-apps/plugin-updater"], undefined);
});

test("desktop launcher keeps token out of stdout scraping, URLs, and generic IPC getters", () => {
  assert.doesNotMatch(mainTs, /ASSEMBLY_TOKEN/);
  assert.doesNotMatch(mainTs, /[?&]token=/);
  assert.doesNotMatch(mainTs, /@tauri-apps\/plugin-shell/);
  assert.match(mainTs, /invoke<BackendInfo>\('start_desktop_backend'\)/);
  assert.match(mainTs, /invoke<string>\('get_desktop_backend_logs'\)/);
  assert.match(mainTs, /window\.location\.href\s*=\s*'\/chat'/);

  // Rust must never expose a generic raw-token retrieval IPC command.
  assert.doesNotMatch(libRs, /fn\s+get_desktop_token\b/);
  assert.match(libRs, /fn\s+desktop_backend_request\b/);
  assert.match(libRs, /fn\s+mint_desktop_run_ticket\b/);
  assert.match(libRs, /fn\s+mint_desktop_ws_ticket\b/);
  assert.match(libRs, /fn\s+shutdown_desktop_backend\b/);
  assert.match(libRs, /RunEvent::Exit/);
  assert.match(desktopAuthRs, /--token-stdin/);
});
