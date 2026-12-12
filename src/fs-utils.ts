import { createHash, randomUUID } from "node:crypto";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Hash } from "node:crypto";

// Leaf filesystem/hash helpers shared across modules.

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function createSha256(): Hash {
  return createHash("sha256");
}

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

// JSON.parse behind a BOM strip. The caller supplies the expected shape;
// validate it at the use site, as with JSON.parse itself.
export function parseJsonBom<T>(text: string): T {
  return JSON.parse(stripBom(text)) as T;
}

// Write via a sibling temp file and rename over the target. The temp file
// uses flag "wx" and mode 0o600; leftovers are unlinked on every path
// (ENOENT after a successful rename is expected and ignored).
export function atomicWriteFileSync(path: string, content: string | Buffer, opts?: { tempPrefix?: string }): void {
  const temp = join(dirname(path), `${opts?.tempPrefix ?? ".omp-freehand-"}${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    try {
      unlinkSync(temp);
    } catch (e) {
      if ((e as { code?: string } | null)?.code !== "ENOENT") throw e;
    }
  }
}
