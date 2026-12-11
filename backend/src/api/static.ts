/**
 * Serves the built frontend from the API process, so production is one service and the
 * browser still talks to /api on the same origin (no CORS). Unknown paths get index.html
 * (single-page app). Paths are resolved inside `root` only.
 */
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { FastifyReply } from "fastify";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}

/** Sends the file for `url`, or index.html. Returns false only if the build has no index.html. */
export async function serveStatic(root: string, url: string, reply: FastifyReply): Promise<boolean> {
  const base = resolve(root);
  const pathname = decodeURIComponent(url.split("?")[0] ?? "/");
  const candidate = resolve(join(base, normalize(pathname)));
  const inside = candidate === base || candidate.startsWith(base + sep);

  const file = inside && (await isFile(candidate)) ? candidate : join(base, "index.html");
  if (!(await isFile(file))) return false;

  const hashedAsset = file.includes(`${sep}assets${sep}`); // Vite fingerprints these
  reply
    .code(200)
    .header("content-type", TYPES[extname(file)] ?? "application/octet-stream")
    .header("cache-control", hashedAsset ? "public, max-age=31536000, immutable" : "no-cache");
  await reply.send(await readFile(file));
  return true;
}
