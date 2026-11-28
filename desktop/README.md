# Assembly desktop (Tauri)

> **Status: experimental — not independently supported.**
>
> The desktop shell under `desktop/` is an unfinished scaffold. The Next.js
> frontend is not wired into it, `productName`/window titles are still the Tauri
> defaults, and sidecar, keyring, and IPC work is incomplete. Do not treat this
> as a working standalone product until the Windows release gate in
> [#19](https://github.com/anubhab7105/Assembly/issues/19) is met.

Use the web frontend plus FastAPI backend described in the
[root README](../README.md) for the supported local development path.

## What exists today

- Tauri 2 shell (`src-tauri/`) with a bundled Python sidecar build step.
- A placeholder `index.html` / `src/main.ts` that starts the sidecar and shows a
  loader. It is not the Assembly UI.
- `src-tauri/capabilities/default.json` grants only core, opener, and
  `shell:allow-open`; the sidecar/keyring permissions needed for a real app are
  not in place.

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

The passphrase-encrypted browser vault is implemented by the web frontend.
Desktop use of that vault and loopback requests to the local backend is
conditional on integrating that frontend into the experimental Tauri shell. The
Windows Credential Manager (`keyring`) adapter exists but is not yet the primary
Settings save path; see [`docs/privacy.md`](../docs/privacy.md).
