// Shared helpers for the plain-Node scripts (no type stripping needed).
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function entryPointMatches(argvPath, moduleUrl) {
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
