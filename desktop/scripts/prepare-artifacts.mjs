import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const WINDOWS_X64_TARGET = "x86_64-pc-windows-msvc";

export const SUPPORTED_SIDECAR_TARGETS = Object.freeze({
  [WINDOWS_X64_TARGET]: Object.freeze({
    builtBinary: "assembly_backend.exe",
    sidecarBinary: `backend-${WINDOWS_X64_TARGET}.exe`,
    peMachine: 0x8664,
  }),
});

export const EXPECTED_FRONTEND_DIST = "../dist";
export const EXPECTED_EXTERNAL_BIN = "binaries/backend";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");

function getTargetSpec(targetTriple = WINDOWS_X64_TARGET) {
  if (!Object.hasOwn(SUPPORTED_SIDECAR_TARGETS, targetTriple)) {
    const supported = Object.keys(SUPPORTED_SIDECAR_TARGETS).join(", ");
    throw new Error(
      `Unsupported sidecar target "${targetTriple}". Supported targets: ${supported}.`,
    );
  }
  return SUPPORTED_SIDECAR_TARGETS[targetTriple];
}

function assertInside(parentDir, childPath, label) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes expected directory (${resolvedChild}).`);
  }
  return resolvedChild;
}

export function getFrontendExportDir(repoRoot = DEFAULT_REPO_ROOT) {
  return path.join(repoRoot, "frontend", "out");
}

export function getStagedFrontendDir(repoRoot = DEFAULT_REPO_ROOT) {
  return path.join(repoRoot, "desktop", "public");
}

export function getBuiltBackendPath(
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
) {
  const spec = getTargetSpec(targetTriple);
  return path.join(repoRoot, "dist", spec.builtBinary);
}

export function resolveSidecarPath(
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
) {
  const spec = getTargetSpec(targetTriple);
  return path.join(repoRoot, "desktop", "src-tauri", "binaries", spec.sidecarBinary);
}

function hasAnyFile(dirPath) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasAnyFile(entryPath)) return true;
  }
  return false;
}

export function validateFrontendExport(dirPath, label = "frontend export") {
  if (!fs.existsSync(dirPath)) {
    throw new Error(
      `Missing ${label} at "${dirPath}". Run "npm run build:frontend" in desktop/ (or "npm run build" in frontend/) first.`,
    );
  }
  const dirStat = fs.statSync(dirPath);
  if (!dirStat.isDirectory()) {
    throw new Error(`Expected ${label} at "${dirPath}" to be a directory.`);
  }

  const indexPath = path.join(dirPath, "index.html");
  if (!fs.existsSync(indexPath) || !fs.statSync(indexPath).isFile()) {
    throw new Error(
      `Invalid ${label} at "${dirPath}": missing index.html. Ensure Next.js static export ("output: 'export'") completed.`,
    );
  }
  if (fs.statSync(indexPath).size === 0) {
    throw new Error(`Invalid ${label} at "${dirPath}": index.html is empty.`);
  }

  const nextDir = path.join(dirPath, "_next");
  if (!fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
    throw new Error(
      `Invalid ${label} at "${dirPath}": missing _next/ directory. Do not stage raw frontend source files.`,
    );
  }
  if (!hasAnyFile(nextDir)) {
    throw new Error(
      `Invalid ${label} at "${dirPath}": _next/ directory contains no generated asset files.`,
    );
  }

  if (fs.existsSync(path.join(dirPath, "node_modules"))) {
    throw new Error(
      `Invalid ${label} at "${dirPath}": unexpected node_modules/ directory found. Stage only frontend/out.`,
    );
  }

  return indexPath;
}

function validatePeHeader(binaryPath, fileSize, expectedMachine, label) {
  if (fileSize < 0x40) {
    throw new Error(
      `Invalid ${label} at "${binaryPath}": file is too small to contain a valid Windows PE header.`,
    );
  }

  const fd = fs.openSync(binaryPath, "r");
  try {
    const dosHeader = Buffer.alloc(0x40);
    const dosBytesRead = fs.readSync(fd, dosHeader, 0, 0x40, 0);
    if (dosBytesRead < 0x40 || dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) {
      throw new Error(
        `Invalid ${label} at "${binaryPath}": missing MZ signature (not a Windows PE executable).`,
      );
    }

    const peOffset = dosHeader.readUInt32LE(0x3c);
    if (peOffset < 0x40 || peOffset + 6 > fileSize) {
      throw new Error(
        `Invalid ${label} at "${binaryPath}": PE header offset (0x${peOffset.toString(16)}) is out of bounds.`,
      );
    }

    const peHeader = Buffer.alloc(6);
    const peBytesRead = fs.readSync(fd, peHeader, 0, 6, peOffset);
    if (
      peBytesRead < 6 ||
      peHeader[0] !== 0x50 ||
      peHeader[1] !== 0x45 ||
      peHeader[2] !== 0x00 ||
      peHeader[3] !== 0x00
    ) {
      throw new Error(
        `Invalid ${label} at "${binaryPath}": missing PE\\0\\0 signature.`,
      );
    }

    const machine = peHeader.readUInt16LE(4);
    if (machine !== expectedMachine) {
      throw new Error(
        `Invalid ${label} at "${binaryPath}": unexpected PE machine type 0x${machine.toString(16)} (expected 0x${expectedMachine.toString(16)} for Windows x64).`,
      );
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function validateSidecarBinary(
  binaryPath,
  label = "backend sidecar binary",
  targetTriple = WINDOWS_X64_TARGET,
) {
  const spec = getTargetSpec(targetTriple);
  if (!fs.existsSync(binaryPath)) {
    throw new Error(
      `Missing ${label} at "${binaryPath}". Run "npm run build:backend" in desktop/ with PyInstaller installed.`,
    );
  }
  const stat = fs.statSync(binaryPath);
  if (!stat.isFile()) {
    throw new Error(`Invalid ${label} at "${binaryPath}": expected a regular file.`);
  }
  if (stat.size === 0) {
    throw new Error(`Invalid ${label} at "${binaryPath}": file is empty (0 bytes).`);
  }
  if (spec.peMachine !== undefined) {
    validatePeHeader(binaryPath, stat.size, spec.peMachine, label);
  }
  return stat.size;
}

export function validateTauriConfig({
  tauriConf,
  targetTriple = WINDOWS_X64_TARGET,
}) {
  getTargetSpec(targetTriple);

  if (!tauriConf || typeof tauriConf !== "object") {
    throw new Error("Invalid tauri.conf.json: expected a JSON object.");
  }
  if (tauriConf.build?.frontendDist !== EXPECTED_FRONTEND_DIST) {
    throw new Error(
      `Invalid tauri.conf.json: build.frontendDist must be "${EXPECTED_FRONTEND_DIST}", got ${JSON.stringify(tauriConf.build?.frontendDist)}.`,
    );
  }

  const externalBin = tauriConf.bundle?.externalBin;
  if (!Array.isArray(externalBin) || !externalBin.includes(EXPECTED_EXTERNAL_BIN)) {
    throw new Error(
      `Invalid tauri.conf.json: bundle.externalBin must include "${EXPECTED_EXTERNAL_BIN}".`,
    );
  }

  if (tauriConf.bundle?.createUpdaterArtifacts !== false) {
    throw new Error(
      "Invalid tauri.conf.json: bundle.createUpdaterArtifacts must stay false until signing and release channels exist.",
    );
  }
}

// Attribute text up to the ">" that closes the tag. A ">" inside a quoted value doesn't close it.
const TAG_ATTRS = String.raw`((?:[^>=]|=(?:\s*"[^"]*"|\s*'[^']*'|(?!\s*["'])))*)`;
const SCRIPT_TAG_RE = new RegExp(String.raw`<script\b${TAG_ATTRS}>([\s\S]*?)<\/script>`, "gi");
const EXECUTABLE_SCRIPT_TYPES = new Set(["", "text/javascript", "application/javascript", "module"]);
const ASSET_TAG_RE = new RegExp(String.raw`<(script|link|img)\b${TAG_ATTRS}>`, "gi");
const CHECKED_LINK_RELS = new Set(["stylesheet", "preload", "icon", "apple-touch-icon", "shortcut"]);

const NAMED_CHARACTER_REFERENCES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes numeric references and the five named ones that HTML serializers use for escaping. */
function decodeCharacterReferences(value) {
  return value.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(amp|lt|gt|quot|apos));/gi, (full, hex, dec, name) => {
    if (name) return NAMED_CHARACTER_REFERENCES[name.toLowerCase()];
    const codePoint = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : full;
  });
}

function parseHtmlAttributes(attrsStr) {
  const attrs = new Map();
  let i = 0;
  const len = attrsStr.length;
  while (i < len) {
    while (i < len && /\s/.test(attrsStr[i])) i += 1;
    if (i >= len || attrsStr[i] === "/") break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrsStr[i])) i += 1;
    const name = attrsStr.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(attrsStr[i])) i += 1;
    let value = "";
    if (i < len && attrsStr[i] === "=") {
      i += 1;
      while (i < len && /\s/.test(attrsStr[i])) i += 1;
      if (i < len && (attrsStr[i] === '"' || attrsStr[i] === "'")) {
        const quote = attrsStr[i];
        i += 1;
        const valStart = i;
        while (i < len && attrsStr[i] !== quote) i += 1;
        value = attrsStr.slice(valStart, i);
        if (i < len) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrsStr[i])) i += 1;
        value = attrsStr.slice(valStart, i);
      }
    }
    if (name && !attrs.has(name)) {
      attrs.set(name, decodeCharacterReferences(value));
    }
  }
  return attrs;
}

function isExecutableInlineScript(attrsStr, body) {
  if (!body.trim()) return false;
  const attrs = parseHtmlAttributes(attrsStr);
  if (attrs.has("src")) return false;
  const rawType = (attrs.get("type") ?? "").trim().toLowerCase();
  return EXECUTABLE_SCRIPT_TYPES.has(rawType);
}

function listHtmlFiles(rootDir) {
  const results = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listHtmlFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".html")) {
      results.push(entryPath);
    }
  }
  return results;
}

export function externalizeInlineScripts(stagedDir) {
  const staticDir = path.join(stagedDir, "_next", "static");
  fs.mkdirSync(staticDir, { recursive: true });
  let count = 0;
  for (const htmlPath of listHtmlFiles(stagedDir)) {
    const original = fs.readFileSync(htmlPath, "utf8");
    let modified = false;
    const updated = original.replace(SCRIPT_TAG_RE, (full, attrs, body) => {
      if (!isExecutableInlineScript(attrs, body)) return full;
      const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
      const filename = `desktop-inline-${hash}.js`;
      const outPath = assertInside(staticDir, path.join(staticDir, filename), "Externalized inline script");
      if (!fs.existsSync(outPath)) {
        fs.writeFileSync(outPath, body, "utf8");
      }
      modified = true;
      count += 1;
      const cleanAttrs = attrs.trim();
      const attrPrefix = cleanAttrs ? ` ${cleanAttrs}` : "";
      return `<script${attrPrefix} src="/_next/static/${filename}"></script>`;
    });
    if (modified) {
      fs.writeFileSync(htmlPath, updated, "utf8");
    }
  }
  return count;
}

function validateStagedHtml(stagedDir, label) {
  const htmlFiles = listHtmlFiles(stagedDir);
  for (const htmlPath of htmlFiles) {
    const html = fs.readFileSync(htmlPath, "utf8");
    const relHtml = path.relative(stagedDir, htmlPath).replaceAll("\\", "/");
    for (const match of html.matchAll(SCRIPT_TAG_RE)) {
      if (isExecutableInlineScript(match[1], match[2])) {
        throw new Error(
          `Invalid ${label}: "${relHtml}" still contains an inline executable <script> incompatible with script-src 'self'.`,
        );
      }
    }
    for (const match of html.matchAll(ASSET_TAG_RE)) {
      const tag = match[1].toLowerCase();
      const attrs = parseHtmlAttributes(match[2]);
      let rawUrl = null;
      if (tag === "script" || tag === "img") {
        rawUrl = attrs.get("src") ?? null;
      } else if (tag === "link") {
        const rel = (attrs.get("rel") ?? "").toLowerCase();
        const tokens = rel.split(/\s+/).filter(Boolean);
        if (tokens.some((tok) => CHECKED_LINK_RELS.has(tok))) {
          rawUrl = attrs.get("href") ?? null;
        }
      }
      if (!rawUrl || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) continue;
      let cleanPath;
      try {
        cleanPath = decodeURIComponent(rawUrl.split(/[?#]/, 1)[0]).replace(/^\/+/, "");
      } catch {
        throw new Error(
          `Invalid ${label}: malformed asset URL "${rawUrl}" referenced by "${relHtml}".`,
        );
      }
      if (!cleanPath) continue;
      const resolved = assertInside(stagedDir, path.join(stagedDir, cleanPath), `Asset "${rawUrl}" in "${relHtml}"`);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(
          `Invalid ${label}: asset "${rawUrl}" referenced by "${relHtml}" does not exist in "${stagedDir}".`,
        );
      }
    }
  }
}

export function validateStagedFrontend(dirPath, label = "staged desktop frontend (desktop/public)") {
  const indexPath = validateFrontendExport(dirPath, label);
  validateStagedHtml(dirPath, label);
  return indexPath;
}

export function stageFrontend({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const desktopDir = path.join(repoRoot, "desktop");
  const stagedDir = assertInside(
    desktopDir,
    getStagedFrontendDir(repoRoot),
    "Staged frontend directory",
  );

  // Invalidate any previous staged output before validating so a failed run never leaves stale assets behind.
  fs.rmSync(stagedDir, { recursive: true, force: true });

  const sourceDir = getFrontendExportDir(repoRoot);
  validateFrontendExport(sourceDir, "Next.js static export (frontend/out)");

  try {
    fs.cpSync(sourceDir, stagedDir, { recursive: true });
    externalizeInlineScripts(stagedDir);
    validateStagedFrontend(stagedDir, "staged desktop frontend (desktop/public)");
  } catch (error) {
    fs.rmSync(stagedDir, { recursive: true, force: true });
    throw error;
  }
  return stagedDir;
}

export function stageBackend({
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
} = {}) {
  const binariesDir = path.join(repoRoot, "desktop", "src-tauri", "binaries");
  const sidecarPath = assertInside(
    binariesDir,
    resolveSidecarPath(repoRoot, targetTriple),
    "Staged backend sidecar path",
  );
  // Invalidate any previous staged binary before validating so a failed run never leaves stale artifacts behind.
  fs.rmSync(sidecarPath, { force: true });

  const builtPath = getBuiltBackendPath(repoRoot, targetTriple);
  const sourceSize = validateSidecarBinary(
    builtPath,
    "PyInstaller backend executable",
    targetTriple,
  );

  fs.mkdirSync(binariesDir, { recursive: true });
  try {
    fs.copyFileSync(builtPath, sidecarPath);

    const stagedSize = validateSidecarBinary(
      sidecarPath,
      "staged backend sidecar",
      targetTriple,
    );
    if (stagedSize !== sourceSize) {
      throw new Error(
        `Staged backend sidecar size mismatch (${stagedSize} bytes vs ${sourceSize} bytes source).`,
      );
    }
  } catch (error) {
    fs.rmSync(sidecarPath, { force: true });
    throw error;
  }
  return sidecarPath;
}

export function verifyArtifacts({
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
} = {}) {
  const tauriConfPath = path.join(repoRoot, "desktop", "src-tauri", "tauri.conf.json");
  if (!fs.existsSync(tauriConfPath)) {
    throw new Error(`Missing Tauri configuration at "${tauriConfPath}".`);
  }
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  validateTauriConfig({ tauriConf, targetTriple });

  const stagedFrontend = getStagedFrontendDir(repoRoot);
  validateStagedFrontend(stagedFrontend, "staged desktop frontend (desktop/public)");

  const sidecarPath = resolveSidecarPath(repoRoot, targetTriple);
  const sidecarBytes = validateSidecarBinary(
    sidecarPath,
    "staged backend sidecar",
    targetTriple,
  );

  return { stagedFrontend, sidecarPath, sidecarBytes };
}

function resolveNpmCli() {
  if (process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  if (fs.existsSync(bundledNpmCli)) {
    return bundledNpmCli;
  }
  return null;
}

function runChecked(command, args, options) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: false,
    ...options,
  });
  if (result.error) {
    throw new Error(`Failed to execute "${command}": ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Command "${command} ${args.join(" ")}" failed with exit code ${result.status}.`);
  }
}

export function buildFrontend({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const frontendDir = path.join(repoRoot, "frontend");
  const stagedDir = assertInside(
    path.join(repoRoot, "desktop"),
    getStagedFrontendDir(repoRoot),
    "Staged frontend directory",
  );
  const exportDir = assertInside(frontendDir, getFrontendExportDir(repoRoot), "Next.js static export directory");
  // Remove previous exported and staged outputs before prerequisite checks so any failed run leaves no stale export behind.
  fs.rmSync(stagedDir, { recursive: true, force: true });
  fs.rmSync(exportDir, { recursive: true, force: true });

  const nodeModulesDir = path.join(frontendDir, "node_modules");
  if (!fs.existsSync(nodeModulesDir)) {
    throw new Error(
      `Missing frontend dependencies at "${nodeModulesDir}". Run "npm ci --legacy-peer-deps" in frontend/ first.`,
    );
  }

  const npmCli = resolveNpmCli();
  if (!npmCli) {
    throw new Error(
      "Could not locate npm-cli.js to build frontend/. Run this command through npm or install Node.js with npm.",
    );
  }

  try {
    runChecked(process.execPath, [npmCli, "run", "build"], {
      cwd: frontendDir,
      env: {
        ...process.env,
        NEXT_PUBLIC_ASSEMBLY_LOCAL: "true",
        NEXT_PUBLIC_APP_MODE: "desktop",
      },
    });
  } catch (error) {
    // A failed build can leave a partial export that a later copy-frontend would accept.
    fs.rmSync(exportDir, { recursive: true, force: true });
    throw error;
  }
  return stageFrontend({ repoRoot });
}

function findPyInstallerCommand(repoRoot = DEFAULT_REPO_ROOT) {
  const venvPython =
    process.platform === "win32"
      ? path.join(repoRoot, ".venv", "Scripts", "python.exe")
      : path.join(repoRoot, ".venv", "bin", "python");
  const pythonCandidates = [
    process.env.PYTHON,
    fs.existsSync(venvPython) ? venvPython : null,
    "python",
    "python3",
  ].filter(Boolean);
  for (const py of pythonCandidates) {
    const check = spawnSync(py, ["-m", "PyInstaller", "--version"], {
      stdio: "ignore",
      shell: false,
    });
    if (!check.error && check.status === 0) {
      return { command: py, argsPrefix: ["-m", "PyInstaller"] };
    }
  }
  const direct = spawnSync("pyinstaller", ["--version"], {
    stdio: "ignore",
    shell: false,
  });
  if (!direct.error && direct.status === 0) {
    return { command: "pyinstaller", argsPrefix: [] };
  }
  throw new Error(
    "PyInstaller is not installed or not on PATH. Install it in your Python 3.11+ environment (e.g. \"pip install pyinstaller\") before running build:backend.",
  );
}

export function buildBackend({
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
} = {}) {
  getTargetSpec(targetTriple);
  const builtPath = assertInside(
    path.join(repoRoot, "dist"),
    getBuiltBackendPath(repoRoot, targetTriple),
    "PyInstaller backend executable path",
  );
  const binariesDir = path.join(repoRoot, "desktop", "src-tauri", "binaries");
  const sidecarPath = assertInside(
    binariesDir,
    resolveSidecarPath(repoRoot, targetTriple),
    "Staged backend sidecar path",
  );
  // Remove previous built and staged outputs before prerequisite checks so any failed run leaves no stale binary behind.
  fs.rmSync(sidecarPath, { force: true });
  fs.rmSync(builtPath, { force: true });

  const specPath = path.join(repoRoot, "assembly_backend.spec");
  if (!fs.existsSync(specPath)) {
    throw new Error(`Missing PyInstaller spec at "${specPath}".`);
  }

  const { command, argsPrefix } = findPyInstallerCommand(repoRoot);
  try {
    runChecked(command, [...argsPrefix, "--noconfirm", specPath], { cwd: repoRoot });
  } catch (error) {
    // A failed build can leave a partial executable that a later copy-backend would accept.
    fs.rmSync(builtPath, { force: true });
    throw error;
  }
  return stageBackend({ repoRoot, targetTriple });
}

/**
 * Explains why `tauri dev` can't start the backend, or returns null if a valid sidecar is staged.
 * `predev` only warns: PyInstaller is too slow to run on every start, and Vite works without it.
 */
export function checkBackend({
  repoRoot = DEFAULT_REPO_ROOT,
  targetTriple = WINDOWS_X64_TARGET,
} = {}) {
  try {
    validateSidecarBinary(resolveSidecarPath(repoRoot, targetTriple), "staged backend sidecar", targetTriple);
    return null;
  } catch (error) {
    const command = "npm run build:backend";
    const hint = error.message.includes(command) ? "" : ` Run "${command}" in desktop/ first.`;
    return `"tauri dev" can't start the backend. ${error.message}${hint}`;
  }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  let targetTriple = WINDOWS_X64_TARGET;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--target") {
      const value = rest[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing value for --target.");
      }
      targetTriple = value;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (!value) {
        throw new Error("Missing value for --target=.");
      }
      targetTriple = value;
    } else {
      throw new Error(`Unknown argument "${arg}".`);
    }
  }
  return { command, targetTriple };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const invoked = path.resolve(process.argv[1]);
  const current = fileURLToPath(import.meta.url);
  if (process.platform === "win32") {
    return invoked.toLowerCase() === current.toLowerCase();
  }
  return invoked === current;
}

if (isMainModule()) {
  try {
    const { command, targetTriple } = parseArgs(process.argv.slice(2));
    switch (command) {
      case "build-frontend": {
        const dest = buildFrontend();
        console.log(`Staged frontend export at ${dest}`);
        break;
      }
      case "copy-frontend": {
        const dest = stageFrontend();
        console.log(`Staged frontend export at ${dest}`);
        break;
      }
      case "build-backend": {
        const dest = buildBackend({ targetTriple });
        console.log(`Staged backend sidecar at ${dest}`);
        break;
      }
      case "copy-backend": {
        const dest = stageBackend({ targetTriple });
        console.log(`Staged backend sidecar at ${dest}`);
        break;
      }
      case "check-backend": {
        const problem = checkBackend({ targetTriple });
        if (problem) console.warn(`[desktop artifacts] WARNING: ${problem}`);
        break;
      }
      case "verify": {
        const result = verifyArtifacts({ targetTriple });
        console.log(
          `Verified desktop artifacts: frontend=${result.stagedFrontend}, sidecar=${result.sidecarPath} (${result.sidecarBytes} bytes)`,
        );
        break;
      }
      case "prepare": {
        buildFrontend();
        buildBackend({ targetTriple });
        const result = verifyArtifacts({ targetTriple });
        console.log(
          `Prepared desktop artifacts: frontend=${result.stagedFrontend}, sidecar=${result.sidecarPath} (${result.sidecarBytes} bytes)`,
        );
        break;
      }
      default:
        throw new Error(
          `Unknown command "${command ?? ""}". Expected one of: build-frontend, copy-frontend, build-backend, copy-backend, check-backend, verify, prepare.`,
        );
    }
  } catch (error) {
    console.error(`[desktop artifacts] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
