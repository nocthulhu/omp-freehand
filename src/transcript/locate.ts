import { isResult, textOf, textOnly } from "../context.ts";
import type { BranchEntry, Located, TranscriptRole } from "./model.ts";

export function messageParts(message: any): { text: string; images: number } {
  const content = message?.content;
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const text: string[] = [];
  let images = 0;
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") text.push(block.text);
    else if (block?.type === "image") images++;
  }
  return { text: text.join("\n"), images };
}

export function imageCount(message: any): number {
  const content = message?.content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "image").length : 0;
}

export function hasSignature(value: any, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 3) return false;
  for (const key of Object.keys(value)) {
    if (/signature/i.test(key) && value[key] != null) return true;
  }
  return false;
}

export function protectedAssistant(message: any): boolean {
  if (!message || message.role !== "assistant") return false;
  if (message.providerPayload != null) return true;
  for (const key of Object.keys(message)) {
    if (/signature|thinking/i.test(key) && message[key] != null && key !== "content") return true;
  }
  if (!Array.isArray(message.content)) return false;
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "thinking" || block.type === "redactedThinking") return true;
    if (hasSignature(block)) return true;
  }
  return false;
}

function entryKey(message: unknown): string | null {
  try {
    return JSON.stringify(message);
  } catch {
    return null;
  }
}
const messageKeyCache = new WeakMap<
  object,
  { role: unknown; content: unknown; stopReason: unknown; key: string | null }
>();
function cachedEntryKey(message: unknown): string | null {
  if (!message || typeof message !== "object") return entryKey(message);
  const record = message as { role?: unknown; content?: unknown; stopReason?: unknown };
  const cached = messageKeyCache.get(message);
  if (
    cached &&
    cached.role === record.role &&
    cached.content === record.content &&
    cached.stopReason === record.stopReason
  )
    return cached.key;
  const key = entryKey(message);
  messageKeyCache.set(message, { role: record.role, content: record.content, stopReason: record.stopReason, key });
  return key;
}

function branchEntries(branch: readonly any[]): { entries: BranchEntry[]; counts: Map<string, number> } {
  const entries: BranchEntry[] = [];
  const counts = new Map<string, number>();
  branch.forEach((entry, index) => {
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") return;
    if (typeof entry.id !== "string" || !entry.id.length) return;
    counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
    entries.push({ id: entry.id, message: entry.message, index, key: null });
  });
  return { entries, counts };
}

export function branchMessageList(branch: readonly any[]): any[] {
  return branch
    .filter((e) => e?.type === "message" && e.message && typeof e.message === "object")
    .map((e) => e.message);
}

export function locateMessages(messages: readonly any[], branch: readonly any[]): Located[] {
  const { entries, counts } = branchEntries(branch);
  const byObject = new Map<any, BranchEntry[]>();
  for (const entry of entries) {
    const list = byObject.get(entry.message);
    if (list) list.push(entry);
    else byObject.set(entry.message, [entry]);
  }
  // Key matching is only needed for cloned messages. Build it on the first
  // miss so a normal append-only request never re-serializes history.
  let byKey: Map<string, BranchEntry[]> | null = null;
  const keyIndex = (): Map<string, BranchEntry[]> => {
    if (byKey) return byKey;
    byKey = new Map();
    for (const entry of entries) {
      const key = (entry.key ??= cachedEntryKey(entry.message));
      if (!key) continue;
      const list = byKey.get(key);
      if (list) list.push(entry);
      else byKey.set(key, [entry]);
    }
    return byKey;
  };
  const used = new Set<BranchEntry>();
  const rows: Located[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    let chosen: BranchEntry | null = null;
    const candidates: BranchEntry[] = [];
    if (message && typeof message === "object") {
      for (const entry of byObject.get(message) ?? []) candidates.push(entry);
      if (!candidates.length) {
        const key = cachedEntryKey(message);
        if (key) for (const entry of keyIndex().get(key) ?? []) candidates.push(entry);
      }
    }
    const unused = candidates.filter((entry) => !used.has(entry) && counts.get(entry.id) === 1);
    if (unused.length === 1) {
      chosen = unused[0]!;
      used.add(chosen);
    }
    const realId = chosen?.id ?? null;
    const entryId =
      isResult(message) && typeof message.toolCallId === "string" && message.toolCallId.length
        ? message.toolCallId
        : (realId ?? `pos:${index}`);
    rows.push({
      index,
      message,
      entry: chosen,
      entryId,
      realId,
      toolCallId: isResult(message) ? message.toolCallId : null,
      group: "",
      editable: false,
    });
  }

  const owners = new Map<string, Located | null>();
  for (const row of rows) {
    if (row.message?.role !== "assistant" || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id.length) continue;
      if (owners.has(block.id)) owners.set(block.id, null);
      else owners.set(block.id, row);
    }
  }
  for (const row of rows) if (!isResult(row.message)) row.group = `g:${row.entryId}`;
  for (const row of rows) {
    if (!isResult(row.message)) continue;
    const owner = owners.get(row.message.toolCallId);
    row.group = owner ? owner.group || `g:${owner.entryId}` : `g:${row.entryId}`;
  }

  const activeToolCounts = new Map<string, number>();
  const branchToolCounts = new Map<string, number>();
  for (const message of messages)
    if (isResult(message))
      activeToolCounts.set(message.toolCallId, (activeToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const message of branchMessageList(branch))
    if (isResult(message))
      branchToolCounts.set(message.toolCallId, (branchToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const row of rows) {
    const message = row.message;
    const stable = row.entryId !== `pos:${row.index}`;
    if (message?.role === "toolResult" && isResult(message)) {
      row.editable =
        stable &&
        textOnly(message) &&
        (activeToolCounts.get(message.toolCallId) ?? 0) === 1 &&
        (branchToolCounts.get(message.toolCallId) ?? 0) === 1;
    } else if (message?.role === "user") {
      row.editable = stable;
    } else if (message?.role === "assistant") {
      row.editable = stable && !protectedAssistant(message);
    } else {
      row.editable = false;
    }
  }
  return rows;
}

// A message the host added without its own session entry is located by position
// ("pos:N"). Positions shift when the host rebuilds context (compaction, notes-backed
// rollover, injected notes), so an omission keyed by position could later remove an
// unrelated message such as OMP's context notes. Such groups are never omitted.

export const isPositionalGroup = (group: string): boolean => group.startsWith("g:pos:");

export function roleFor(message: any): TranscriptRole | null {
  if (isResult(message)) return "toolResult";
  if (message?.role === "user" || message?.role === "assistant") return message.role;
  return null;
}

export function currentText(row: Located, edits: Map<string, string>, structuralText: Map<string, string>): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  return structuralText.get(row.entryId) ?? messageParts(row.message).text;
}
