# Assembly — Windows Release Guide

> **Status: experimental — not independently supported.** The Tauri desktop app stages and opens the Next.js frontend export, while desktop key management in Settings and `/models` is temporarily **gated off** until [#93](https://github.com/anubhab7105/Assembly/issues/93) integrates the OS keyring. This guide is a procedure draft, not a claim that a release works. Clean isolated Windows VM verification is deferred to the parent release gate in [#19](https://github.com/anubhab7105/Assembly/issues/19).

This document outlines the prerequisites, build instructions, and expected behaviors for the Assembly Windows Desktop application. It also includes a test checklist for verifying builds on a clean Windows VM.

## Prerequisites

- **WebView2**: Required for the Tauri frontend to run. Windows 10/11 typically comes with WebView2 pre-installed, but the Tauri MSI installer will automatically bootstrap and install it if it is missing.
- **Node.js (`^20.19.0 || >=22.12.0`) & npm**: Required to build the frontend and Tauri app (matches locked Vite 8.3.4).
- **Rust (Cargo)**: Required to compile the Tauri shell — use the **`x86_64-pc-windows-msvc`** toolchain and Visual Studio C++ build tools so Tauri bundles the matching MSVC-named sidecar.
- **Python 3.11+ x64, backend dependencies, & PyInstaller**: Select an x64 Python 3.11+ interpreter before creating `.venv` so PyInstaller builds an x64 sidecar (`pip install -r requirements.txt pyinstaller` in the same Python environment / `.venv`).

## Build Commands

Start from the **repository root**. Install Python, frontend, and desktop dependencies once, then run the Tauri build from `desktop/`. **Concurrent build or staging commands in the same checkout are unsupported** — run one build at a time.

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

`npm run build` runs the `prebuild` artifact pipeline (`build:backend`, `build:frontend`, `verify:artifacts`) and `tsc && vite build` for the desktop shell, but does **not** produce an installer. The Tauri build is the step that bundles the sidecar and writes the MSI.

`desktop/scripts/prepare-artifacts.mjs` handles staging and validation:
1. `build:backend`: deletes any stale `dist/assembly_backend.exe` and staged sidecar, builds `assembly_backend.spec` with PyInstaller, removes partial output if the build fails, validates the Windows x64 PE header (`Machine === 0x8664`), and stages it to `desktop/src-tauri/binaries/backend-x86_64-pc-windows-msvc.exe` (matching `externalBin: ["binaries/backend"]`).
2. `build:frontend`: deletes any previous `frontend/out/` and `desktop/public/`, runs `npm run build` in `frontend/` with `NEXT_PUBLIC_ASSEMBLY_LOCAL=true` and `NEXT_PUBLIC_APP_MODE=desktop`, validates `frontend/out/` (non-empty `index.html` and `_next/`, rejecting raw source / `node_modules/`), copies it to `desktop/public/`, externalizes executable inline JS `<script>` tags into `/_next/static/desktop-inline-<hash>.js` so they run under `#92`'s `script-src 'self'` CSP, and verifies root-relative local HTML asset references (`script[src]`, `link[href]` for stylesheet/preload/icon, and `img[src]`; CSS `url(...)` references are not scanned). If the build or staging fails, it removes the partial output. Vite copies `desktop/public/` into `desktop/dist/` (`frontendDist: "../dist"`) and builds `desktop/splash.html` (`app.windows[0].url = "splash.html"`), which redirects to `/` once the sidecar is ready.
3. `verify:artifacts`: verifies `tauri.conf.json`, the staged frontend export (no inline executable scripts, HTML asset refs present), and the non-empty x64 PE sidecar binary before packaging, failing with actionable errors if anything is missing or invalid.
4. `tauri build`: compiles the Rust binary, bundles the sidecar, and produces an MSI installer in `desktop/src-tauri/target/release/bundle/msi/` and an NSIS installer in `bundle/nsis/`. This guide covers the MSI.

Both `desktop/public/` and `desktop/src-tauri/binaries/` are gitignored generated artifacts. Run `npm run test:config` in `desktop/` for offline regression checks of config paths and missing-artifact failures.

> **Auto-updater status:** Explicitly disabled (`bundle.createUpdaterArtifacts: false` in `desktop/src-tauri/tauri.conf.json`; `tauri-plugin-updater` is not installed). Do not enable auto-update until code signing, release-channel configuration, and artifact validation are implemented and tested.

> **Known runtime limitation:** Full sidecar/keyring/IPC integration and clean isolated Windows VM verification remain tracked under #19 / #93. Inline HTML `style="..."` attributes remain ignored under `#92`'s `style-src 'self';` CSP, while stylesheets load from `/_next/static/chunks/*.css`.

> **No in-app navigation yet:** The packaged app opens on the public homepage, which has no link to Chat, History, Models, or Settings. Steps in this guide that need those pages, including History export, are blocked until the app links to them.

## Application Data and Logs

- **Data Directory**: The application data, including the `assembly.db` SQLite database (which stores backend execution and quota records), is located at:
  `%LOCALAPPDATA%\Assembly\Assembly\assembly.db`
  *(e.g., `C:\Users\<username>\AppData\Local\Assembly\Assembly\assembly.db`)*
  In desktop mode, unless `QUOTA_SALT` is set, the same folder also holds `quota_salt`, which the backend uses to match saved quota records to your keys.
- **API Keys**: The supported **browser** workspace stores new keys in the local browser profile using IndexedDB with a localStorage fallback, by default without application-level encryption or a passphrase. The user can add a passphrase in Settings to encrypt them. In **desktop mode**, Settings (`/settings`) and `/models` key management are **temporarily gated off** (displaying an explanatory notice) so browser-profile key storage and OS-keyring bulk deletion are not exposed until [#93](https://github.com/anubhab7105/Assembly/issues/93) integrates Windows Credential Manager (`src/core/keystore.py`). `/chat` only reads an existing browser-profile key record. Older or encrypted records are left unchanged, and Chat shows a notice instead of the unlock prompt. This restriction covers the app's UI: the native keyring commands in `desktop_auth.rs`, including bulk clear, still exist but no screen calls them. Restricting them natively is part of `#93`. Do not expect Credential Manager entries until `#93` lands and is verified on a clean Windows VM.
- **Logs**:
  - The app captures the Python sidecar's output in memory. It doesn't write a log file.
  - If the backend fails to start, the splash screen shows a "Show Logs" link with the most recent output.
  - After a successful start, the packaged app has no way to view these logs. Launching `assembly-desktop.exe` from a command prompt doesn't print them.

## Uninstall Behavior

When uninstalling the application via "Add or Remove Programs":
- **Application Files**: The installed binaries and frontend assets in `C:\Program Files\Assembly` will be removed.
- **History & Data**: Two separate stores exist. The backend SQLite database (`%LOCALAPPDATA%\Assembly\Assembly\assembly.db`) stores backend execution records and is **retained** by default on uninstall. However, the **History UI** (`DesktopStorage` in `frontend/src/lib/storage.ts`) reads and exports from client-side **WebView profile storage** (IndexedDB / `localStorage`), **not** from SQLite. Clearing or losing the WebView profile clears the History UI even when `assembly.db` remains. History export is currently blocked in the packaged app because nothing links to it, so don't clear the WebView profile if you need that history. Clearing it also deletes any provider keys saved there.
- **API Keys**: The browser workspace stores new keys as local browser-profile values, unencrypted unless the user adds a passphrase. Desktop Settings/Models key management is temporarily gated off until `#93` integrates Windows Credential Manager; Credential Manager entries should only be expected for keys explicitly written through the keyring adapter.

## SmartScreen and Code Signing

By default, the produced MSI installer is unsigned. When a user runs it, they will encounter a **Windows Defender SmartScreen** warning (a blue screen stating "Windows protected your PC"). 
- **To proceed (Unsigned)**: Users must click **"More info"**, and then click **"Run anyway"**.

### Options for Code Signing
Sign the binary and MSI with a code signing certificate to build SmartScreen reputation. New files can still show the warning until they have enough [reputation](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation):
1. **Standard OV (Organization Validation) Certificate**: Removes the warning over time as the application builds "reputation" with Microsoft.
2. **EV (Extended Validation) Certificate**: Also builds reputation over time. It no longer removes the warning immediately. Requires a hardware token or cloud HSM.
3. **Azure Trusted Signing** (now Artifact Signing): Microsoft's cloud-based signing service, which needs no hardware token. Requires an Azure subscription.

To sign the Tauri build, configure signing under `bundle.windows` in `tauri.conf.json` (for example, `signCommand`).

---

## Testing Checklist (Clean Windows VM)

Use this checklist to verify a release build on a clean Windows VM:

- [ ] **Install**: Copy the generated `.msi` file to the VM. Run the installer. Acknowledge the SmartScreen prompt (More info -> Run anyway). Confirm the installation finishes successfully.
- [ ] **Launch**: Open the application from the Start Menu. Verify the splash screen appears, connects to the backend, and loads the main frontend UI.
- [ ] *(Blocked until the app links to Settings)* **Settings gate**: Open Settings and verify it displays *"Desktop key management is not yet available"* referencing `#93`, without allowing WebView key saving or OS keyring bulk deletion.
- [ ] **Restart**: Close the application window completely. Reopen it from the Start Menu to ensure the backend starts up correctly a second time.
- [ ] *(Deferred until `#93` provides OS keyring credential setup and the app links to Settings)* **Add Keys**: In Settings, add disposable test keys for providers that cover at least two model families, the minimum for a run, and verify each key tests successfully.
- [ ] *(Deferred until `#93` and the app links to Chat)* **Run Execution**: Start a conversation that triggers a multi-agent execution (ensure it takes ~3 minutes to complete). Verify that the agents can communicate, debate, and resolve the final consensus.
- [ ] *(Deferred until `#93` and the app links to Chat)* **Restart after the run**: Once the execution has finished, close the application window completely and reopen it from the Start Menu.
- [ ] *(Deferred until `#93` and the app links to History)* **History Persists**: After that second restart, verify that the previous conversation and its 3-minute execution result still appear in the History view (stored in the WebView profile) and note separately whether `%LOCALAPPDATA%\Assembly\Assembly\assembly.db` exists on disk. If you plan to clear WebView site data after uninstalling, export History from the History view before closing the app because retaining `assembly.db` alone does not restore the History UI.
- [ ] *(Deferred until `#93` and the app links to History)* **Export History (if keeping)**: Before closing and uninstalling, export History from the History view if you want to keep UI history across WebView profile cleanup. The export doesn't include saved keys.
- [ ] *(Deferred until `#93` and the app links to Settings)* **Remove test keys**: After OS keyring integration is enabled under `#93`, remove any disposable API keys created for testing before uninstalling.
- [ ] **Uninstall**: Close the application. Go to "Add or Remove Programs" and uninstall the application. Verify the installation folder is removed.
- [ ] *(Optional post-uninstall cleanup)*: Clear WebView site data separately if the WebView profile remains after uninstall. This deletes everything the app saved there, including History, settings, and any saved provider keys. A History export doesn't include the keys, so skip this step if you still need them, or if you need the History and couldn't export it. Inspect Windows Credential Manager separately only when testing code paths that explicitly use the keyring adapter. Delete `%LOCALAPPDATA%\Assembly` to remove the backend data. This folder is shared with the local workspace, and the History export doesn't include it. If you need its execution or quota records, close the app and any local workspace, then back up the whole folder first. Restoring `assembly.db` without `quota_salt` leaves the saved quota records unmatched to your keys.
