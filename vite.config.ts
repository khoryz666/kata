import { defineConfig, loadEnv, type Plugin } from "vite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IncomingMessage } from "node:http";

// The product's two pages: the Studio (planner, digital twin and public demo) and the app.
const PAGES = ["studio", "app", "admin"];

// Serves the Vercel functions in /api during `npm run dev`, so the whole
// product runs locally without the Vercel CLI.
// Dev only: render.html posts finished twin stills here; they land in tools/renders/.
function renderSaver(): Plugin {
  return {
    name: "render-saver",
    configureServer(server) {
      server.middlewares.use("/__render", async (req, res) => {
        const name = new URL(req.url ?? "/", "http://localhost").searchParams.get("name") ?? "";
        if (req.method !== "POST" || !/^[a-z0-9-]+$/.test(name)) {
          res.statusCode = 400;
          res.end();
          return;
        }
        const dir = resolve(process.cwd(), "tools/renders");
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, `${name}.png`), await readBody(req));
        res.end("saved");
      });
    },
  };
}

// Production serves /demo from studio.html (see vercel.json); do the same in dev.
function demoRoute(): Plugin {
  return {
    name: "demo-route",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/demo") req.url = `/studio.html${url.search}`;
        next();
      });
    },
  };
}

function localApi(): Plugin {
  return {
    name: "local-api",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const match = url.pathname.match(/^\/api\/([a-z-]+)$/);
        if (!match) return next();

        try {
          const mod = await server.ssrLoadModule(`/api/${match[1]}.ts`);
          const method = req.method ?? "GET";
          const handler = mod[method] as ((r: Request) => Promise<Response>) | undefined;
          if (!handler) {
            res.statusCode = 405;
            res.end();
            return;
          }

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === "string") headers.set(key, value);
            else if (Array.isArray(value)) headers.set(key, value.join(", "));
          }
          if (!headers.has("x-forwarded-for")) headers.set("x-forwarded-for", req.socket.remoteAddress ?? "127.0.0.1");

          const hasBody = method !== "GET" && method !== "HEAD";
          const response = await handler(
            new Request(url, { method, headers, body: hasBody ? new Uint8Array(await readBody(req)) : undefined }),
          );

          res.statusCode = response.status;
          response.headers.forEach((value, key) => res.setHeader(key, value));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (err) {
          server.ssrFixStacktrace(err as Error);
          next(err);
        }
      });
    },
  };
}

// The security headers live in vercel.json; the dev server and preview send the same ones.
// Dev only: localhost is http, so drop HSTS and upgrade-insecure-requests, and let hot reload connect.
function securityHeaders(dev: boolean): Record<string, string> {
  const config = JSON.parse(readFileSync(resolve(process.cwd(), "vercel.json"), "utf8")) as {
    headers?: { source: string; headers: { key: string; value: string }[] }[];
  };
  const headers: Record<string, string> = {};
  for (const { key, value } of config.headers?.find((h) => h.source === "/(.*)")?.headers ?? []) {
    headers[key] = value;
  }
  if (!dev) return headers;

  delete headers["Strict-Transport-Security"];
  headers["Content-Security-Policy"] = headers["Content-Security-Policy"]
    .split(";")
    .map((d) => d.trim())
    .filter((d) => d && d !== "upgrade-insecure-requests")
    .map((d) => (d.startsWith("connect-src ") ? `${d} ws://localhost:*` : d))
    .join("; ");
  return headers;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

export default defineConfig(({ mode }) => {
  // Make .env.local visible to the API handlers in dev, like Vercel does in production.
  Object.assign(process.env, loadEnv(mode, process.cwd(), ""));

  return {
    plugins: [demoRoute(), localApi(), renderSaver()],
    server: { port: 4318, headers: securityHeaders(true) },
    preview: { port: 4318, headers: securityHeaders(true) },
    build: {
      // three.js gets a chunk of its own, cached once for the Studio and the app's 3D screens.
      // Rapier (2 MB, WebAssembly inlined) loads only when a plan throws something, so it is
      // allowed past the warning limit on purpose.
      chunkSizeWarningLimit: 2100,
      rollupOptions: {
        input: Object.fromEntries(PAGES.map((p) => [p, resolve(process.cwd(), `${p}.html`)])),
        output: {
          codeSplitting: {
            groups: [{ name: "three", test: /node_modules[\/]three[\/]/ }],
          },
        },
      },
    },
  };
});
