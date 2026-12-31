# Assembly desktop (Tauri)

> **Status: experimental — not independently supported.**
>
> The desktop shell under `desktop/` stages and opens the Next.js frontend
> export, while sidecar, keyring, and IPC work remains incomplete.
> Do not treat this as a working standalone product until the Windows release gate
> in [#19](https://github.com/anubhab7105/Assembly/issues/19) is met.

Use the web frontend plus FastAPI backend described in the
[root README](../README.md) for the supported local development path.

## What exists today

- Tauri 2 shell (`src-tauri/`) with a bundled Python sidecar build step.
- A splash launcher (`splash.html` / `src/main.ts`) that starts the sidecar,
  shows a loader, and redirects to the staged Next.js frontend at `/`.
- `src-tauri/capabilities/default.json` grants `core:default` and scoped
  `opener:allow-open-url` (`https://*`, `http://*`); the full sidecar/keyring
  IPC flows needed for a complete app are tracked separately under
  [#93](https://github.com/anubhab7105/Assembly/issues/93).
- `src-tauri/tauri.conf.json` configures Assembly product identity
  (`productName: "Assembly"`, `identifier: "com.anubhabdas.assembly"`),
  a least-privilege desktop CSP (`script-src 'self'; style-src 'self';` with
  externalized styles in `src/styles.css` and external `/theme-bootstrap.js`),
  and `externalBin: ["binaries/backend"]` (staged on Windows as
  `binaries/backend-x86_64-pc-windows-msvc.exe` for bundling as `backend.exe`).
- **Auto-update status:** Explicitly disabled (`bundle.createUpdaterArtifacts: false`;
  `tauri-plugin-updater` is not installed and no release channel or signing
  keys are configured). Do not enable auto-update until code signing,
  release-channel configuration, and artifact verification are implemented.

## Build commands

### Prerequisites (Windows x64 target)

- Node.js `^20.19.0 || >=22.12.0` and npm (required by locked Vite 8.3.4; installed in both `frontend/` via `npm ci --legacy-peer-deps` and `desktop/` via `npm ci`)
- Python 3.11+ **x64** (select the x64 interpreter before creating `.venv` so PyInstaller builds an x64 PE sidecar) with backend dependencies and PyInstaller installed in the same environment (`pip install -r requirements.txt pyinstaller` in `.venv`)
- Rust (Cargo) **`x86_64-pc-windows-msvc`** toolchain and Visual Studio C++ build tools for `npm run tauri build` (matching the staged MSVC-named sidecar)

### Artifact flow

`desktop/scripts/prepare-artifacts.mjs` connects the real build outputs to Tauri and fails loudly when any artifact is missing or invalid:

- **Frontend export:** `frontend/out/` (previous export deleted before `build:frontend` rebuilds it; partial output removed if the build fails; must contain non-empty `index.html` and non-empty `_next/`, never raw source or `node_modules/`) → staged cleanly to `desktop/public/` (invalidated before validation; partial output removed on failure) with executable inline JS `<script>` tags extracted to deterministic `/_next/static/desktop-inline-<hash>.js` files so Next.js hydrates under `#92`'s `script-src 'self'` CSP, and root-relative local HTML asset references (`script[src]`, `link[href]` for stylesheet/preload/icon, and `img[src]`) verified (CSS `url(...)` references are not scanned) → copied by Vite into `desktop/dist/` (`frontendDist: "../dist"`). The splash screen builds from `desktop/splash.html` (`app.windows[0].url = "splash.html"`) and redirects to `/` once the sidecar reports ready.
- **Backend sidecar:** `dist/assembly_backend.exe` (previous file deleted before rebuilding from `assembly_backend.spec`) → partial output removed if the build fails → validated as a non-empty Windows x64 PE executable (`Machine === 0x8664`) → staged to `desktop/src-tauri/binaries/backend-x86_64-pc-windows-msvc.exe` (matching `externalBin: ["binaries/backend"]`).

Both staged directories (`desktop/public/` and `desktop/src-tauri/binaries/`) are gitignored. **Concurrent build or staging commands in the same checkout are unsupported** — run one build at a time.

Run the setup and installer commands below from the **repository root** (PowerShell 5.1 compatible):

```powershell
python -m venv .venv
$env:PYTHON = "$PWD\.venv\Scripts\python.exe"
.\.venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
cd frontend
npm.cmd ci --legacy-peer-deps
cd ..\desktop
npm.cmd ci
npm.cmd run tauri build
```

Optional individual commands (run inside `desktop/` — not needed before `npm.cmd run tauri build`, which runs them via `prebuild`):

```powershell
npm.cmd run build:frontend    # runs Next.js static export with NEXT_PUBLIC_ASSEMBLY_LOCAL=true and NEXT_PUBLIC_APP_MODE=desktop
npm.cmd run copy:frontend     # re-stages an existing frontend/out (must already be exported with those flags)
npm.cmd run build:backend     # builds assembly_backend.spec via PyInstaller and stages the sidecar
npm.cmd run verify:artifacts  # verifies tauri.conf.json, staged HTML asset refs, and x64 PE sidecar
npm.cmd run test:config       # runs offline packaging config and artifact validation tests
npm.cmd run build             # prebuild (backend + frontend + verify) then tsc && vite build
```

To run the app in development, build the backend sidecar once first (inside `desktop/`). The staged sidecar is gitignored, so a clean checkout has none, and `npm run dev` only warns when it is missing. Build it again after backend changes:

```powershell
npm.cmd run build:backend
npm.cmd run tauri dev
```

Only `npm run tauri build` produces the MSI and NSIS installers.

### Known limitations (why desktop remains experimental)

- **No in-app navigation yet:** the app opens on the public homepage, which has no link to Chat, History, Models, or Settings. History export is therefore blocked too.
- **Desktop key management is temporarily gated:** Settings (`/settings`, including direct navigation) and key-saving in `/models` display an explanatory notice and do not write to the WebView profile or invoke OS keyring bulk deletion until [#93](https://github.com/anubhab7105/Assembly/issues/93) integrates Windows Credential Manager / OS keyring storage (including separate/explicit confirmation for OS clear and save/clear concurrency handling).
- Sidecar/keyring/IPC integration remains incomplete on `main` (closed PRs #99 and #107 were not merged; current desktop auth scaffolding lives in `desktop/src-tauri/src/desktop_auth.rs`).
- Clean isolated Windows VM verification is deferred to the parent release gate in [#19](https://github.com/anubhab7105/Assembly/issues/19) (local Windows 11 host verification only so far).
- Inline HTML `style="..."` attributes elsewhere in the app may still be ignored under `#92`'s `style-src 'self';` CSP (all CSS stylesheets load cleanly from `/_next/static/chunks/*.css`, and the hidden provider-card container in `KeysManager` uses stylesheet classes instead of inline styles); strict CSP is intentionally not weakened. The same CSP blocks the inline script and styles inside the decorative homepage globe, so it shows as a white circle with unstyled text.
- **Contributor avatars don't load:** `/contributors` links its avatars from GitHub, and the CSP's `img-src 'self' data:` blocks them. Names, usernames, and profile links still show.

## Release status

The end-to-end Windows build, installer, branding, and clean-VM verification are
tracked by [#19](https://github.com/anubhab7105/Assembly/issues/19).
[`docs/windows-release.md`](../docs/windows-release.md) is a procedure draft, not
a claim that the release works.

The local browser key store (IndexedDB with a localStorage fallback, plus one-time migration or forgetting/re-adding for legacy passphrase-encrypted v3/v2 records) is implemented by the **web** frontend, by default without a passphrase or application-level encryption. The user can add a passphrase in Settings to encrypt saved keys. In **desktop mode**, the staged Next.js frontend gates Settings (`/settings`) and `/models` key management off until [#93](https://github.com/anubhab7105/Assembly/issues/93) wires them to Windows Credential Manager (`src/core/keystore.py`). See [`docs/privacy.md`](../docs/privacy.md).
