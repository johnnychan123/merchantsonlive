import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { resolve4 } from "node:dns/promises";
import { promisify } from "node:util";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { PROBE_ENDPOINT } from "@mol/contracts";

const execFileAsync = promisify(execFile);

const API_UPSTREAM = process.env.API_UPSTREAM || "http://api:3000";

const ALLOWED_HOSTS = (process.env.VITE_ALLOWED_HOSTS || "127.0.0.1,localhost")
  .split(",")
  .map((h) => h.trim())
  .filter((h) => h.length > 0 && h !== "*" && h !== "true");

/**
 * Uncached IPv4 lookup via glibc getent (fresh OS getaddrinfo per probe),
 * avoiding Bun 1.3.5's internal 30s DNS cache and long-lived UDP event-loop timeouts
 * across container stop/start IP reassignments.
 */
async function resolveIPv4ViaGetent(
  hostname: string,
  perAttemptTimeoutMs = 1_100,
  maxAttempts = 2,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { stdout } = await execFileAsync("getent", ["ahostsv4", hostname], {
        timeout: perAttemptTimeoutMs,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const ip = line.trim().split(/\s+/)[0];
        if (ip && isIP(ip) === 4) return ip;
      }
      throw new Error("DNS_NO_A_RECORD");
    } catch (err) {
      lastErr = err;
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }) | undefined;
      const timedOut = Boolean(e?.killed || e?.signal === "SIGTERM" || e?.signal === "SIGKILL");
      if (!timedOut || attempt >= maxAttempts) {
        throw err;
      }
    }
  }
  throw lastErr ?? new Error("DNS_RESOLVE_FAILED");
}

async function resolveUpstreamOrigin(upstreamUrl: URL): Promise<string> {
  const host = upstreamUrl.hostname;
  if (isIP(host) !== 0 || host === "localhost") {
    return upstreamUrl.origin;
  }

  let ip: string;
  try {
    ip = await resolveIPv4ViaGetent(host, 1_100, 2);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      const addrs = await resolve4(host);
      if (!addrs[0]) throw new Error("DNS_NO_RECORD");
      ip = addrs[0];
    } else {
      throw err;
    }
  }
  const portPart = upstreamUrl.port ? `:${upstreamUrl.port}` : "";
  return `${upstreamUrl.protocol}//${ip}${portPart}`;
}

async function fetchUpstreamProbe(
  pathname: string,
  search: string,
): Promise<{ status: number; cacheControl: string; contentType: string; body: string }> {
  const upstreamUrl = new URL(`${pathname}${search}`, API_UPSTREAM);
  const resolvedOrigin = await resolveUpstreamOrigin(upstreamUrl);
  const targetUrl = `${resolvedOrigin}${upstreamUrl.pathname}${upstreamUrl.search}`;

  const upstream = await fetch(targetUrl, {
    method: "GET",
    headers: {
      Host: upstreamUrl.host,
      Accept: "application/json",
      Connection: "close",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(3_000),
  });

  return {
    status: upstream.status,
    cacheControl: upstream.headers.get("cache-control") ?? "no-store",
    contentType:
      upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    body: await upstream.text(),
  };
}

function strictProbeProxyPlugin(): Plugin {
  return {
    name: "strict-probe-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url ?? "/";
        const parsed = new URL(rawUrl, "http://127.0.0.1");

        if (parsed.pathname !== PROBE_ENDPOINT) {
          if (
            parsed.pathname.startsWith("/api/") ||
            parsed.pathname === "/verify" ||
            parsed.pathname.startsWith("/verify/")
          ) {
            res.statusCode = 404;
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ code: "NOT_FOUND" }));
            return;
          }
          next();
          return;
        }

        if (req.method !== "GET") {
          res.statusCode = 405;
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Allow", "GET");
          res.end();
          return;
        }

        try {
          const upstream = await fetchUpstreamProbe(parsed.pathname, parsed.search);
          res.statusCode = upstream.status;
          res.setHeader("Cache-Control", upstream.cacheControl);
          res.setHeader("Content-Type", upstream.contentType);
          res.end(upstream.body);
        } catch {
          res.statusCode = 502;
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ code: "UPSTREAM_UNAVAILABLE" }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), strictProbeProxyPlugin()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    cors: false,
    allowedHosts: ALLOWED_HOSTS,
  },
});
