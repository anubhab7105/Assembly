import { invoke } from '@tauri-apps/api/core';

interface BackendInfo {
  running: boolean;
  port: number | null;
  api_url: string | null;
}

async function startBackend() {
  const statusEl = document.getElementById('status')!;
  const errorEl = document.getElementById('error')!;
  const loaderEl = document.getElementById('loader')!;
  const logLinkEl = document.getElementById('log-link')!;

  const showStartupError = (message: string) => {
    loaderEl.classList.add('is-hidden');
    statusEl.classList.add('is-hidden');
    errorEl.classList.add('is-visible');
    errorEl.innerText = message;
    logLinkEl.classList.add('is-visible');
  };

  logLinkEl.onclick = async () => {
    try {
      const sanitizedLogs = await invoke<string>('get_desktop_backend_logs');
      const tail = sanitizedLogs.substring(Math.max(0, sanitizedLogs.length - 1000));
      alert('Backend Logs (sanitized):\n\n' + (tail || '(no logs captured)'));
    } catch {
      alert('Backend logs are currently unavailable.');
    }
  };

  statusEl.innerText = 'Starting backend sidecar...';

  try {
    // Rust spawns the sidecar, delivers the per-launch token over private stdin,
    // verifies /health on loopback, and returns only non-secret status metadata.
    const info = await invoke<BackendInfo>('start_desktop_backend');
    if (!info.running || !info.port) {
      throw new Error('Backend started without reporting a ready loopback port.');
    }

    statusEl.innerText = 'Loading frontend...';

    // Navigate without embedding any secret token or port in the URL query string.
    // Chat links to Settings and History. The public homepage doesn't.
    window.location.href = '/chat';
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    showStartupError(message);
  }
}

startBackend();
