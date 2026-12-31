import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
// @ts-expect-error type error without @types/node package
import path from "node:path";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { fileURLToPath } from "node:url";
const host = process.env.TAURI_DEV_HOST;
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "public");

function resolveStagedHtmlRoute(pathname: string): string | null {
  if (pathname === "/") return "/index.html";
  if (pathname === "/splash.html" || pathname.includes(".")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const trimmed = decoded.replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "/index.html";
  const candidates = [`${trimmed}.html`, path.join(trimmed, "index.html")];
  for (const rel of candidates) {
    const abs = path.resolve(publicDir, rel);
    const inside = path.relative(publicDir, abs);
    if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return `/${inside.split(path.sep).map(encodeURIComponent).join("/")}`;
    }
  }
  return null;
}

// https://vite.dev/config/
export default defineConfig(() => ({

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // In dev mode there is no project-root index.html (the splash entry is splash.html),
  // so rewrite "/" and extensionless routes to their staged Next.js HTML files in public/.
  plugins: [
    {
      name: "assembly-staged-frontend-root",
      apply: "serve",
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url && (req.method === "GET" || req.method === "HEAD")) {
            const qIndex = req.url.indexOf("?");
            const pathname = qIndex === -1 ? req.url : req.url.slice(0, qIndex);
            const search = qIndex === -1 ? "" : req.url.slice(qIndex);
            const target = resolveStagedHtmlRoute(pathname);
            if (target) {
              req.url = `${target}${search}`;
            }
          }
          next();
        });
      },
    },
  ],
  build: {
    rollupOptions: {
      input: {
        splash: "splash.html",
      },
    },
  },
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
