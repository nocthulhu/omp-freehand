import { sha256Hex } from "../fs-utils.ts";
import { transcriptOverlayRecords } from "../transcript-journal.ts";
import { currentText, isPositionalGroup, locateMessages, protectedAssistant } from "./locate.ts";
import { TRANSCRIPT_ENTRY } from "./model.ts";
import type { Located, StructuralNote, StructuralState, StructuralTextEdit } from "./model.ts";

export function emptyStructural(): StructuralState {
  return { omitGroups: [], restoreGroups: [], notes: [], textEdits: [] };
}

export function normalizeStructural(value: any): StructuralState {
  const source = value && typeof value === "object" ? value : {};
  const strings = (v: any): string[] =>
    Array.isArray(v) ? [...new Set(v.filter((x: any) => typeof x === "string" && x.length))] : [];
  const notes: StructuralNote[] = [];
  for (const raw of Array.isArray(source.notes) ? source.notes : []) {
    if (!raw || typeof raw.text !== "string" || !raw.text.length) continue;
    const afterId = raw.afterId === undefined ? null : raw.afterId;
    if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
    const id =
      typeof raw.id === "string" && raw.id.length
        ? raw.id
        : `note:${sha256Hex(`${afterId ?? ""}\u0000${raw.text}\u0000${notes.length}`).slice(0, 16)}`;
    if (notes.some((n) => n.id === id)) continue;
    notes.push({ id, afterId, text: raw.text });
  }
  const textEdits: StructuralTextEdit[] = [];
  for (const raw of Array.isArray(source.textEdits) ? source.textEdits : []) {
    if (!raw || typeof raw.id !== "string" || !raw.id.length || typeof raw.replacement !== "string") continue;
    const found = textEdits.find((e) => e.id === raw.id);
    if (found) found.replacement = raw.replacement;
    else textEdits.push({ id: raw.id, replacement: raw.replacement });
  }
  const restores = strings(source.restoreGroups);
  const restored = new Set(restores);
  return {
    omitGroups: strings(source.omitGroups).filter((g) => !restored.has(g)),
    restoreGroups: restores,
    notes,
    textEdits,
  };
}

export function textEditMap(structural: StructuralState): Map<string, string> {
  const map = new Map<string, string>();
  for (const edit of structural.textEdits) map.set(edit.id, edit.replacement);
  return map;
}

function cloneMessage(message: any, content: any): any {
  const descriptors = Object.getOwnPropertyDescriptors(message);
  descriptors.content = { ...descriptors.content, value: content };
  return Object.create(Object.getPrototypeOf(message), descriptors);
}

function replaceMessageText(message: any, text: string): any {
  if (typeof message.content === "string") return cloneMessage(message, text);
  if (!Array.isArray(message.content)) return cloneMessage(message, [{ type: "text", text }]);
  let placed = false;
  const content: any[] = [];
  for (const block of message.content) {
    if (block?.type === "text") {
      if (!placed) {
        content.push({ ...block, text });
        placed = true;
      }
    } else content.push(block);
  }
  if (!placed) content.unshift({ type: "text", text });
  return cloneMessage(message, content);
}

export function readStructural(branch: readonly any[]): StructuralState {
  const omitted = new Set<string>();
  const restored = new Set<string>();
  const notes: StructuralNote[] = [];
  const textEdits = new Map<string, string>();
  const usedNoteIds = new Set<string>();
  let noteCounter = 0;
  // A custom overlay transaction expands into its projection parts; a legacy
  // entry is its own record, and a state marker yields no records at all.
  for (const branchEntry of branch)
    for (const entry of transcriptOverlayRecords(branchEntry)) {
      if (
        entry?.type !== "custom" ||
        entry.customType !== TRANSCRIPT_ENTRY ||
        !entry.data ||
        typeof entry.data !== "object"
      )
        continue;
      const data = entry.data as any;
      if (Array.isArray(data.omitGroups))
        for (const group of data.omitGroups)
          if (typeof group === "string" && group.length) {
            omitted.add(group);
            restored.delete(group);
          }
      if (Array.isArray(data.restoreGroups))
        for (const group of data.restoreGroups)
          if (typeof group === "string" && group.length) {
            omitted.delete(group);
            restored.add(group);
          }
      if (Array.isArray(data.notes)) {
        for (const raw of data.notes) {
          if (!raw || typeof raw !== "object") continue;
          const text = raw.text;
          let id = typeof raw.id === "string" && raw.id.length ? raw.id : "";
          if (text === null) {
            if (id) {
              const index = notes.findIndex((note) => note.id === id);
              if (index >= 0) notes.splice(index, 1);
              usedNoteIds.delete(id);
            }
            continue;
          }
          if (typeof text !== "string" || !text.length) continue;
          const afterId = raw.afterId === undefined ? null : raw.afterId;
          if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
          if (!id) {
            do {
              id = `note:${sha256Hex(`${afterId ?? ""}\u0000${text}\u0000${noteCounter++}`).slice(0, 16)}`;
            } while (usedNoteIds.has(id));
          }
          const note = { id, afterId: afterId as string | null, text };
          const index = notes.findIndex((existing) => existing.id === id);
          if (index >= 0) notes[index] = note;
          else notes.push(note);
          usedNoteIds.add(id);
        }
      }
      if (Array.isArray(data.textEdits)) {
        for (const raw of data.textEdits) {
          if (!raw || typeof raw.id !== "string" || !raw.id.length) continue;
          if (raw.replacement === null) textEdits.delete(raw.id);
          else if (typeof raw.replacement === "string") textEdits.set(raw.id, raw.replacement);
        }
      }
    }
  return {
    omitGroups: [...omitted],
    restoreGroups: [...restored],
    notes,
    textEdits: [...textEdits].map(([id, replacement]) => ({ id, replacement })),
  };
}

export function applyStructural(messages: any[], branch: readonly any[], structural: StructuralState): any[] {
  const state = normalizeStructural(structural);
  const restored = new Set(state.restoreGroups);
  const omitted = new Set(state.omitGroups.filter((group) => !restored.has(group) && !isPositionalGroup(group)));
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const kept = rows.filter((row) => !omitted.has(row.group));

  let changed = kept.length !== rows.length;
  const output: { row: Located; message: any }[] = [];
  for (const row of kept) {
    let message = row.message;
    const replacement = textMap.get(row.entryId);
    if (
      replacement !== undefined &&
      (message?.role === "user" || message?.role === "assistant") &&
      replacement !== currentText(row, new Map(), new Map())
    ) {
      if (message.role !== "assistant" || !protectedAssistant(message)) {
        message = replaceMessageText(message, replacement);
        changed = true;
      }
    }
    output.push({ row, message });
  }

  const ids = new Set<string>();
  for (const item of output) ids.add(item.row.entryId);
  const start: StructuralNote[] = [];
  const after = new Map<number, StructuralNote[]>();
  const orphan: StructuralNote[] = [];
  let lastIndex = new Map<string, number>();
  output.forEach((item, index) => lastIndex.set(item.row.entryId, index));
  for (const note of state.notes) {
    if (note.afterId === null) {
      start.push(note);
      continue;
    }
    let index = lastIndex.get(note.afterId);
    if (index === undefined) {
      const grouped = output.filter((item) => item.row.group === note.afterId);
      if (grouped.length) index = output.indexOf(grouped[grouped.length - 1]!);
    }
    if (index === undefined) {
      orphan.push(note);
      continue;
    }
    const list = after.get(index);
    if (list) list.push(note);
    else after.set(index, [note]);
  }
  if (start.length || after.size || orphan.length) changed = true;
  if (!changed) return messages;

  const result: any[] = [];
  const noteMessage = (note: StructuralNote) => ({ role: "user", content: `[note] ${note.text}` });
  for (const note of start) result.push(noteMessage(note));
  output.forEach((item, index) => {
    result.push(item.message);
    for (const note of after.get(index) ?? []) result.push(noteMessage(note));
  });
  for (const note of orphan) result.push(noteMessage(note));
  return result;
}
