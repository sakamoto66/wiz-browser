/**
 * Receives the workers' result archives on this machine through a cloudflared quick tunnel. Only
 * `PUT /<random token>/<name>.tar.gz` is accepted, and nothing is ever overwritten.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { Collector } from "../types.ts";

/** Cloudflare refuses larger request bodies on the free plan. */
const MAX_BYTES = 100 * 1024 ** 2;
const DNS_POLL_MS = 5_000;
const DNS_TRIES = 36;

/** The receiving server; an archive gets its final name only once all of it has arrived. */
export function receiver(inbox: string, token: string, maxBytes = MAX_BYTES): Server {
  const route = new RegExp(`^/${token}/([A-Za-z0-9_-]{1,64}\\.tar\\.gz)$`);
  const inFlight = new Set<string>();
  return createServer((req, res) => {
    const name = req.method === "PUT" ? route.exec(req.url ?? "")?.[1] : undefined;
    if (!name) return void res.writeHead(404).end();
    const path = join(inbox, name);
    const part = `${path}.part`;
    if (inFlight.has(name) || existsSync(path) || existsSync(part)) {
      return void res.writeHead(409).end("already received\n");
    }
    inFlight.add(name);

    let ownsPart = false;
    let fd: number;
    try {
      fd = openSync(part, "wx", 0o600);
      ownsPart = true;
    } catch (error) {
      inFlight.delete(name);
      const conflict = (error as NodeJS.ErrnoException).code === "EEXIST";
      return void res.writeHead(conflict ? 409 : 500).end(conflict ? "already received\n" : undefined);
    }

    let file: ReturnType<typeof createWriteStream>;
    try {
      file = createWriteStream(part, { fd });
    } catch {
      closeSync(fd);
      rmSync(part, { force: true });
      inFlight.delete(name);
      return void res.writeHead(500).end();
    }

    let size = 0;
    let ending = false;
    let done = false;
    const cleanup = (removePart: boolean) => {
      if (removePart && ownsPart) {
        ownsPart = false;
        rmSync(part, { force: true });
      }
      inFlight.delete(name);
    };
    const abort = (status: number) => {
      if (done) return;
      done = true;
      file.destroy();
      cleanup(true);
      if (!res.headersSent) res.writeHead(status).end();
    };
    file.on("error", () => abort(500));
    req.on("aborted", () => abort(400));
    req.on("error", () => abort(400));
    req.on("data", (chunk: Buffer) => {
      if (done || ending) return;
      size += chunk.length;
      if (size > maxBytes) abort(413);
      else file.write(chunk);
    });
    req.on("end", () => {
      if (done || ending) return;
      ending = true;
      file.end(() => {
        if (done) return;
        done = true;
        try {
          renameSync(part, path);
          ownsPart = false;
          if (!res.headersSent) res.writeHead(201).end("ok\n");
        } catch {
          if (!res.headersSent) res.writeHead(500).end();
        } finally {
          cleanup(ownsPart);
        }
      });
    });
  });
}

/**
 * Waits until public DNS has the tunnel's name. Asked over DoH: asking the system resolver too early leaves it caching
 * "no such host".
 */
async function registered(origin: string): Promise<boolean> {
  const query = `https://cloudflare-dns.com/dns-query?type=A&name=${new URL(origin).hostname}`;
  for (let attempt = 0; attempt < DNS_TRIES; attempt += 1) {
    await new Promise((done) => setTimeout(done, DNS_POLL_MS));
    const found = await fetch(query, { headers: { accept: "application/dns-json" } })
      .then(async (res) => Boolean(((await res.json()) as { Answer?: unknown[] }).Answer?.length))
      .catch(() => false);
    if (found) return true;
  }
  return false;
}

export async function openCollector(inbox: string): Promise<Collector> {
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString("hex");
  const server = receiver(inbox, token);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The receiver has no port");

  const tunnel = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${address.port}`], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const close = () => {
    tunnel.kill();
    server.close();
    server.closeAllConnections();
  };
  try {
    const origin = await new Promise<string>((found, failed) => {
      let log = "";
      tunnel.stderr.on("data", (chunk: Buffer) => {
        appendFileSync(join(inbox, "cloudflared.log"), chunk, { mode: 0o600 });
        log += chunk.toString();
        const url = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(log)?.[0];
        if (url) found(url);
      });
      tunnel.on("error", (error) => failed(new Error(`cloudflared failed to start: ${error.message}`)));
      tunnel.on("exit", (code) => failed(new Error(`cloudflared exited (${code}); see ${inbox}/cloudflared.log`)));
    });
    if (!(await registered(origin))) throw new Error(`The tunnel's name never appeared in DNS: ${origin}`);
    return {
      url: `${origin}/${token}`,
      received: (name) => {
        const path = join(inbox, `${name}.tar.gz`);
        return existsSync(path) ? path : null;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
