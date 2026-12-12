import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { digest } from "../context.ts";
import { docParts, docPrefix, entrySerialization, transcriptOutput } from "./hashing.ts";
import { MAX_TRANSCRIPT_FILE_BYTES, TRANSCRIPT_VERSION } from "./model.ts";
import type { TranscriptDoc } from "./model.ts";

export function byteSize(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
}

function safeSessionLeaf(sessionId: string): string {
  const raw = String(sessionId);
  let safe = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
  if (!safe) safe = "session";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`;
  // A suffix keeps distinct session IDs distinct after lossy sanitization and
  // keeps the path stable for the same input.
  if (safe !== raw || raw.length > 96) safe = `${safe.slice(0, 80)}-${digest(raw).slice(0, 12)}`;
  return safe;
}

export function transcriptPathFor(sessionId: string, baseDir?: string): string {
  if (typeof sessionId !== "string" || !sessionId.length) throw new Error("A session ID is required for a transcript path");
  const root = baseDir ? resolve(baseDir) : join(tmpdir(), "omp-freehand");
  const dir = join(root, safeSessionLeaf(sessionId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* POSIX mode is best-effort on non-POSIX filesystems. */ }
  return join(dir, "transcript.json");
}

export function writeTranscriptFile(path: string, doc: TranscriptDoc, opts?: { previousHash?: string }): string {
  if (typeof path !== "string" || !path.length) throw new Error("A transcript path is required");
  if (!doc || doc.version !== TRANSCRIPT_VERSION || (doc.scope !== "safe" && doc.scope !== "full") || !Array.isArray(doc.entries)) throw new Error("Invalid transcript document");
  // A built document carries its per-entry serialization. Reuse it only while
  // the exact entries array, hash and envelope are unchanged.
  const parts = docParts.get(doc);
  let hash: string;
  let pretty: string[];
  if (parts && doc.hash === parts.hash && parts.scope === doc.scope && parts.instructions === doc.instructions && parts.entries === doc.entries && parts.entries.length === doc.entries.length) {
    hash = parts.hash;
    pretty = parts.pretty;
  } else {
    const compact = doc.entries.map(entry => entrySerialization(entry).compact);
    hash = digest(`${docPrefix(doc.scope, doc.instructions)}${compact.join(",")}]}`);
    pretty = doc.entries.map(entry => entrySerialization(entry).pretty);
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  let exists = false;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing to write a transcript through a non-regular path");
    exists = true;
  } catch (e: unknown) {
    // Node fs errors carry a string `code`; anything else is a real failure.
    if ((e as { code?: string } | null)?.code !== "ENOENT") throw e;
  }
  // Skip an unchanged rewrite from the caller's in-memory hash; never re-read
  // and hash the previous file. The lstat check above still refuses symlinks.
  if (exists && opts?.previousHash !== undefined && opts.previousHash === hash) return hash;
  const output = transcriptOutput(doc, hash, pretty);
  if (byteSize(output) > MAX_TRANSCRIPT_FILE_BYTES) throw new Error("Transcript exceeds the 32 MiB limit");
  const temp = join(dir, `.transcript-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, output, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
  }
  return hash;
}

export function statMatches(path: string, expected: { size: number; mtimeMs: number }): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === expected.size && Math.abs(stat.mtimeMs - expected.mtimeMs) < 1;
  } catch {
    return false;
  }
}
