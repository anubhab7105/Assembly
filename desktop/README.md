# Assembly desktop (Tauri)

> **Status: experimental — not independently supported.**
>
> The desktop shell under `desktop/` is an unfinished scaffold. The Next.js
> frontend is not wired into it, and sidecar, keyring, and IPC work is incomplete.
> Do not treat this as a working standalone product until the Windows release gate
> in [#19](https://github.com/anubhab7105/Assembly/issues/19) is met.

Use the web frontend plus FastAPI backend described in the
[root README](../README.md) for the supported local development path.

## What exists today

- Tauri 2 shell (`src-tauri/`) with a bundled Python sidecar build step.
- A placeholder `index.html` / `src/main.ts` that starts the sidecar and shows a
  loader. It is not the Assembly UI.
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

`desktop/package.json` separates the two builds:

```bash
cd desktop
npm ci
npm run build          # tsc + vite build for desktop/src (does NOT build an installer)
npm run tauri build    # bundles the sidecar and produces the Windows installer
```

Only `npm run tauri build` produces an MSI/NSIS package. The `prebuild` step
builds the PyInstaller sidecar and copies the frontend output.

## Release status

The end-to-end Windows build, installer, branding, and clean-VM verification are
tracked by [#19](https://github.com/anubhab7105/Assembly/issues/19).
[`docs/windows-release.md`](../docs/windows-release.md) is a procedure draft, not
a claim that the release works.

The local browser key store (IndexedDB with a localStorage fallback, plus one-time migration or forgetting/re-adding for legacy passphrase-encrypted v3/v2 records) is implemented by the web frontend, by default without a passphrase or application-level encryption. The user can add a passphrase in Settings to encrypt saved keys. Desktop use of that Settings flow and loopback requests to the local backend is conditional on integrating the web frontend into the experimental Tauri shell; the current Tauri shell does not use the web Settings flow, and the Windows Credential Manager (`keyring`) adapter exists but is not yet the primary Settings save path. See [`docs/privacy.md`](../docs/privacy.md).
