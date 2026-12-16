import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BATCH_ENTRY } from "../src/common.ts";
import { markerFor, readEdits } from "../src/context.ts";
import {
  TRANSCRIPT_ENTRY,
  adoptTranscript,
  applyStructural,
  buildTranscript,
  cacheEditDecision,
  emptyStructural,
  prepareTranscriptEdit,
  prepareTranscriptRange,
  readStructural,
  readTranscriptChanges,
  transcriptPathFor,
  writeTranscriptFile,
} from "../src/transcript.ts";
import { settleTranscriptTransaction, stageTranscriptTransaction } from "../src/transcript-journal.ts";

const text = (value) => ({ type: "text", text: value });
const call = (id, name) => ({ type: "toolCall", id, name, arguments: { path: "x" } });
const result = (id, name, body) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [text(body)] });
const msg = (id, role, content, more = {}) => ({ id, type: "message", message: { role, content, ...more } });
const assistant = (id, content, more = {}) =>
  msg(id, "assistant", content, {
    api: "anthropic-messages",
    provider: "test",
    model: "model",
    timestamp: 1,
    stopReason: "toolUse",
    ...more,
  });
const resultEntry = (id, callId, name, body) => ({ id, type: "message", message: result(callId, name, body) });
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-transcript-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture() {
  const branch = [
    msg("u1", "user", "Please inspect the cache and report the important rows."),
    assistant("a1", [text("I will inspect two files."), call("t1", "read"), call("t2", "bash")]),
    resultEntry("r1", "t1", "read", "read output " + "A".repeat(400)),
    resultEntry("r2", "t2", "bash", "bash output " + "B".repeat(400)),
    msg("u2", "user", [
      text("Now check the logs carefully."),
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]),
    assistant("a2", [call("t3", "grep")], { timestamp: 2 }),
    resultEntry("r3", "t3", "grep", "grep output " + "C".repeat(300)),
    assistant("a3", [text("Done.")], { timestamp: 3, stopReason: "stop" }),
  ];
  return { branch, messages: branch.map((entry) => entry.message) };
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function entry(doc, id) {
  const found = doc.entries.find((row) => row.id === id);
  assert(found, `entry ${id}`);
  return found;
}

function writeEdited(dir, doc) {
  const target = path.join(dir, "edited.json");
  writeTranscriptFile(target, doc);
  return target;
}

test("buildTranscript exposes stable ids, groups, current text and image counts", () => {
  const { branch, messages } = fixture();
  const edits = new Map([["t1", `${markerFor("t1")}\nsaved summary`]]);
  const doc = buildTranscript(messages, branch, edits, emptyStructural(), "safe");

  assert.equal(doc.version, 1);
  assert.equal(doc.scope, "safe");
  assert.match(doc.instructions, /shorten/i);
  assert.equal(entry(doc, "u1").id, "u1");
  assert.equal(entry(doc, "t1").id, "t1");
  assert.equal(entry(doc, "t1").tool, "read");
  assert.equal(entry(doc, "t1").text, `${markerFor("t1")}\nsaved summary`);
  assert.equal(entry(doc, "u2").images, 1);
  assert.equal(entry(doc, "a1").group, entry(doc, "t1").group);
  assert.equal(entry(doc, "a1").group, entry(doc, "t2").group);
  assert.notEqual(entry(doc, "a1").group, entry(doc, "u1").group);
  assert.equal(entry(doc, "u1").editable, false);
  assert.equal(entry(doc, "a1").editable, false);
  assert.equal(entry(doc, "t1").editable, true);
  assert.ok(doc.hash.match(/^[a-f0-9]{64}$/));

  const full = buildTranscript(messages, branch, new Map(), emptyStructural(), "full");
  assert.equal(entry(full, "u1").editable, true);
  assert.equal(entry(full, "a3").editable, true);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(doc)));
});

test("transcriptPathFor creates a private stable path and writeTranscriptFile skips unchanged content", (t) => {
  const dir = temporary(t);
  const target = transcriptPathFor("root session/one", dir);
  assert.equal(path.dirname(path.dirname(target)), dir);
  assert.equal(path.basename(target), "transcript.json");
  assert.match(path.basename(path.dirname(target)), /^root_session_one-[a-f0-9]{12}$/);
  assert.equal(transcriptPathFor("root session/one", dir), target);
  assert.ok(fs.statSync(path.dirname(target)).isDirectory());

  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const hash = writeTranscriptFile(target, doc);
  assert.equal(hash, doc.hash);
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(parsed.hash, hash);

  fs.utimesSync(target, 1000, 1000);
  assert.equal(writeTranscriptFile(target, doc, { previousHash: hash }), hash);
  assert.ok(Math.abs(fs.statSync(target).mtimeMs - 1_000_000) < 3_000, "unchanged content must not be rewritten");

  const edited = copy(doc);
  entry(edited, "u1").text = "Short.";
  const next = writeTranscriptFile(target, edited, { previousHash: hash });
  assert.notEqual(next, hash);
  assert.ok(fs.statSync(target).mtimeMs > 1_000_000);
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).hash, next);
});

test("manual JSON edits with a stale snapshot hash are still detected", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const target = writeEdited(dir, doc);
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(parsed.hash, doc.hash);
  parsed.entries.find((row) => row.id === "t1").text = "manual shorter text";
  fs.writeFileSync(target, JSON.stringify(parsed));
  const changes = readTranscriptChanges(target, doc, "safe");
  assert.equal(changes.status, "changed");
  assert.equal(changes.toolEdits.length, 1);
  assert.equal(changes.toolEdits[0].id, "t1");
});

test("shortening and dropping tool results produce marker-prefixed journal edits", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const edited = copy(doc);
  entry(edited, "t1").text = "short read summary";
  entry(edited, "t2").text = null;
  const target = writeEdited(dir, edited);
  const changes = readTranscriptChanges(target, doc, "safe");
  assert.equal(changes.status, "changed");
  assert.equal(changes.toolEdits.length, 2);
  const first = changes.toolEdits.find((edit) => edit.id === "t1");
  const second = changes.toolEdits.find((edit) => edit.id === "t2");
  assert.match(first.replacement, /^\[FH t1; recall\]\nshort read summary$/);
  assert.ok(first.replacement.length < entry(doc, "t1").text.length);
  assert.equal(second.replacement, markerFor("t2"));

  const adopted = adoptTranscript({ path: target, lastDoc: doc, scope: "safe", branch, edits: new Map() });
  assert.equal(adopted.status, "changed");
  assert.equal(adopted.journal.length, 1);
  assert.equal(adopted.journal[0].entryType, BATCH_ENTRY);
  assert.deepEqual(
    adopted.journal[0].payload.edits.map((edit) => edit.id),
    ["t1", "t2"],
  );
});

test("whole-group omission and restoration are atomic; partial deletion is rejected", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const group = entry(doc, "a1").group;

  const omitted = copy(doc);
  omitted.entries = omitted.entries.filter((row) => row.group !== group);
  const target = writeEdited(dir, omitted);
  const changes = readTranscriptChanges(target, doc, "safe");
  assert.equal(changes.status, "changed");
  assert.deepEqual(changes.omitGroups, [group]);
  assert.equal(changes.toolEdits.length, 0);
  assert.equal(changes.reason, undefined);

  const partial = copy(doc);
  partial.entries = partial.entries.filter((row) => row.id !== "t1");
  const partialTarget = writeEdited(dir, partial);
  const rejected = readTranscriptChanges(partialTarget, doc, "safe");
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.reason, /partially deleted/i);
  assert.deepEqual(rejected.omitGroups, []);
  assert.equal(rejected.toolEdits.length, 0);

  // Building the post-omission document keeps the full branch manifest, so a
  // complete group can be restored without guessing or fabricating ids.
  const withoutA1 = messages.filter(
    (message) => message !== branch[1].message && message !== branch[2].message && message !== branch[3].message,
  );
  const omittedDoc = buildTranscript(withoutA1, branch, new Map(), emptyStructural(), "safe");
  const restoreTarget = writeEdited(dir, doc);
  const restore = readTranscriptChanges(restoreTarget, omittedDoc, "safe");
  assert.equal(restore.status, "changed");
  assert.deepEqual(restore.restoreGroups, [group]);
  assert.deepEqual(restore.omitGroups, []);
});

test("changed ids, roles, fabricated entries and group additions are rejected whole", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");

  const changedId = copy(doc);
  entry(changedId, "u1").id = "fabricated-id";
  let changes = readTranscriptChanges(writeEdited(dir, changedId), doc, "safe");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /fabricated|unknown/i);
  assert.deepEqual(changes.toolEdits, []);

  const changedRole = copy(doc);
  entry(changedRole, "u1").role = "assistant";
  changes = readTranscriptChanges(writeEdited(dir, changedRole), doc, "safe");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /changed role/i);

  const fabricated = copy(doc);
  fabricated.entries.splice(1, 0, {
    id: "fake-call",
    role: "assistant",
    group: entry(doc, "u1").group,
    editable: true,
    text: "fabricated",
  });
  changes = readTranscriptChanges(writeEdited(dir, fabricated), doc, "safe");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /fabricated|unknown/i);
});

test("safe scope keeps user and assistant text read-only while full scope shortens both", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const safe = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const full = buildTranscript(messages, branch, new Map(), emptyStructural(), "full");

  const editUser = (doc) => {
    const next = copy(doc);
    entry(next, "u1").text = "short user";
    return next;
  };
  let changes = readTranscriptChanges(writeEdited(dir, editUser(safe)), safe, "safe");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /read-only in safe scope/i);
  changes = readTranscriptChanges(writeEdited(dir, editUser(full)), full, "full");
  assert.equal(changes.status, "changed");
  assert.deepEqual(changes.textEdits, [{ id: "u1", replacement: "short user" }]);
  assert.deepEqual(changes.assistantEdits, []);

  const editAssistant = (doc) => {
    const next = copy(doc);
    entry(next, "a3").text = "ok";
    return next;
  };
  changes = readTranscriptChanges(writeEdited(dir, editAssistant(safe)), safe, "safe");
  assert.equal(changes.status, "rejected");
  changes = readTranscriptChanges(writeEdited(dir, editAssistant(full)), full, "full");
  assert.equal(changes.status, "changed");
  assert.deepEqual(changes.textEdits, [{ id: "a3", replacement: "ok" }]);
  assert.deepEqual(changes.assistantEdits, [{ id: "a3", replacement: "ok" }]);

  // A document built under safe scope cannot be applied under full scope.
  changes = readTranscriptChanges(writeEdited(dir, editAssistant(safe)), safe, "full");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /scope changed/i);
});

test("assistant messages carrying thinking or signatures are not editable", (t) => {
  const dir = temporary(t);
  const base = fixture();
  const branch = [
    ...base.branch,
    assistant("a-thinking", [text("protected answer"), { type: "thinking", thinking: "private" }], {
      timestamp: 4,
      stopReason: "stop",
    }),
    assistant("a-signed", [text("signed answer"), { type: "text", text: "other", signature: "sig" }], {
      timestamp: 5,
      stopReason: "stop",
    }),
  ];
  const messages = branch.map((row) => row.message);
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "full");
  assert.equal(entry(doc, "a-thinking").editable, false);
  assert.equal(entry(doc, "a-signed").editable, false);
  assert.equal(entry(doc, "a3").editable, true);

  const edit = copy(doc);
  entry(edit, "a-thinking").text = "wrong";
  const changes = readTranscriptChanges(writeEdited(dir, edit), doc, "full");
  assert.equal(changes.status, "rejected");
  assert.match(changes.reason, /not editable|thinking|signature/i);
  assert.deepEqual(changes.textEdits, []);
});

test("notes insert at their documented position and can be moved only in full scope", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const note = { id: "note:keep", role: "note", group: "note", editable: true, text: "remember this" };
  const withNote = copy(doc);
  const userIndex = withNote.entries.findIndex((row) => row.id === "u1");
  withNote.entries.splice(userIndex + 1, 0, note);
  const target = writeEdited(dir, withNote);
  const changes = readTranscriptChanges(target, doc, "safe");
  assert.equal(changes.status, "changed");
  assert.deepEqual(
    changes.notes.map((item) => ({ id: item.id, afterId: item.afterId, text: item.text })),
    [{ id: "note:keep", afterId: "u1", text: "remember this" }],
  );
  assert.equal(changes.notesChanged, true);
  const safeWithNote = buildTranscript(
    messages,
    branch,
    new Map(),
    { ...emptyStructural(), notes: [{ id: "note:keep", afterId: "u1", text: "remember this" }] },
    "safe",
  );
  const fullWithNote = buildTranscript(
    messages,
    branch,
    new Map(),
    { ...emptyStructural(), notes: [{ id: "note:keep", afterId: "u1", text: "remember this" }] },
    "full",
  );
  const movedSafe = copy(safeWithNote);
  movedSafe.entries = movedSafe.entries.filter((row) => row.id !== "note:keep");
  const safeAfter = movedSafe.entries.findIndex((row) => row.id === "u2") + 1;
  movedSafe.entries.splice(safeAfter, 0, note);
  let move = readTranscriptChanges(writeEdited(dir, movedSafe), safeWithNote, "safe");
  assert.equal(move.status, "rejected");
  assert.match(move.reason, /moving note/i);
  const movedFull = copy(fullWithNote);
  movedFull.entries = movedFull.entries.filter((row) => row.id !== "note:keep");
  const fullAfter = movedFull.entries.findIndex((row) => row.id === "u2") + 1;
  movedFull.entries.splice(fullAfter, 0, note);
  move = readTranscriptChanges(writeEdited(dir, movedFull), fullWithNote, "full");
  assert.equal(move.status, "changed");
  assert.deepEqual(
    move.notes.map((item) => item.afterId),
    ["u2"],
  );
});

test("applyStructural omits pairs atomically, inserts notes, edits text and preserves untouched message identity", () => {
  const { branch, messages } = fixture();
  const group = `g:a1`;
  const structural = {
    omitGroups: [group],
    restoreGroups: [],
    notes: [{ id: "n1", afterId: "u2", text: "keep an eye on the log rotation" }],
    textEdits: [{ id: "u2", replacement: "Check logs." }],
  };
  const before = messages.slice();
  const applied = applyStructural(messages, branch, structural);

  assert.deepEqual(messages, before, "input must not be mutated");
  const ids = applied
    .filter((message) => message.role === "assistant")
    .map((message) => message.content.find((block) => block?.type === "toolCall")?.id)
    .filter(Boolean);
  assert.deepEqual(ids, ["t3"], "omitted assistant tool calls and all results disappear together");
  assert.equal(
    applied.some((message) => message.toolCallId === "t1" || message.toolCallId === "t2"),
    false,
  );
  assert.equal(
    applied.some((message) => message.toolCallId === "t3"),
    true,
  );
  const a2 = applied.find(
    (message) =>
      message.role === "assistant" && message.content.some((block) => block?.type === "toolCall" && block.id === "t3"),
  );
  assert(a2, "the surviving tool call remains");
  assert(
    applied.some((message) => message.role === "toolResult" && message.toolCallId === "t3"),
    "the surviving result remains",
  );
  assert.equal(
    applied.find(
      (message) =>
        message.role === "user" && typeof message.content === "string" && message.content.startsWith("Please inspect"),
    ),
    messages[0],
    "untouched message identity is preserved",
  );
  const u2 = applied.find(
    (message) =>
      message.role === "user" &&
      Array.isArray(message.content) &&
      message.content.some((block) => block?.type === "text" && block.text === "Check logs."),
  );
  assert(u2, "full-scope user text edit applied");
  assert(
    u2.content.some((block) => block.type === "image"),
    "non-text user blocks are preserved",
  );
  const note = applied.find(
    (message) => message.role === "user" && message.content === "[note] keep an eye on the log rotation",
  );
  assert(note, "note inserted as a user text message");
  const noteIndex = applied.indexOf(note);
  const u2Index = applied.indexOf(u2);
  assert.equal(noteIndex, u2Index + 1, "note follows its anchor");

  const untouched = applyStructural(messages, branch, emptyStructural());
  assert.equal(untouched, messages);
});

test("journal replay reconstructs structural omissions, notes and edits", () => {
  const { branch, messages } = fixture();
  const group = `g:a1`;
  const journal = [
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { omitGroups: [group] } },
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { restoreGroups: [group] } },
    {
      type: "custom",
      customType: TRANSCRIPT_ENTRY,
      data: { notes: [{ id: "n1", afterId: "u1", text: "first note" }] },
    },
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { textEdits: [{ id: "u2", replacement: "short" }] } },
    { type: "custom", customType: "unrelated", data: { omitGroups: [`g:u1`] } },
  ];
  const replayed = readStructural([...branch, ...journal]);
  assert.deepEqual(replayed.omitGroups, []);
  assert.deepEqual(replayed.restoreGroups, [group]);
  assert.deepEqual(replayed.notes, [{ id: "n1", afterId: "u1", text: "first note" }]);
  assert.deepEqual(replayed.textEdits, [{ id: "u2", replacement: "short" }]);

  const applied = applyStructural(messages, [...branch, ...journal], replayed);
  assert.equal(
    applied.some((message) => message.content === "[note] first note"),
    true,
  );
  assert.equal(
    applied.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((block) => block?.type === "text" && block.text === "short"),
    ),
    true,
  );
  assert.equal(applied.filter((message) => message.toolCallId === "t1").length, 1, "restored group is intact");
});

test("adoptTranscript returns the existing batch shape plus one structural journal entry", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const full = buildTranscript(messages, branch, new Map(), emptyStructural(), "full");
  const edited = copy(full);
  entry(edited, "t1").text = "brief";
  entry(edited, "u1").text = "Inspect the cache.";
  const withNote = copy(edited);
  const noteIndex = withNote.entries.findIndex((row) => row.id === "u2") + 1;
  withNote.entries.splice(noteIndex, 0, {
    id: "note:adopt",
    role: "note",
    group: "note",
    editable: true,
    text: "adopted note",
  });
  const target = writeEdited(dir, withNote);
  const adopted = adoptTranscript({ path: target, lastDoc: full, scope: "full", branch, edits: new Map() });
  assert.equal(adopted.status, "changed");
  assert.equal(adopted.journal.length, 2);
  assert.equal(adopted.journal[0].entryType, BATCH_ENTRY);
  assert.equal(adopted.journal[1].entryType, TRANSCRIPT_ENTRY);
  assert.equal(adopted.journal[0].payload.edits[0].id, "t1");
  assert.deepEqual(adopted.journal[1].payload.textEdits, [{ id: "u1", replacement: "Inspect the cache." }]);
  assert.equal(adopted.journal[1].payload.notes[0].text, "adopted note");

  const nextBranch = [
    ...branch,
    ...adopted.journal.map((item) => ({ type: "custom", customType: item.entryType, data: item.payload })),
  ];
  const replayed = readStructural(nextBranch);
  assert.deepEqual(replayed.textEdits, [{ id: "u1", replacement: "Inspect the cache." }]);
  assert.equal(replayed.notes[0].text, "adopted note");
  const applied = applyStructural(messages, nextBranch, replayed);
  assert.equal(
    applied.some((message) => typeof message.content === "string" && message.content === "Inspect the cache."),
    true,
  );
  assert.equal(
    applied.some((message) => message.content === "[note] adopted note"),
    true,
  );
});

test("unchanged files and malformed files are reported without changes", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const target = writeEdited(dir, doc);
  assert.equal(readTranscriptChanges(target, doc, "safe").status, "unchanged");

  fs.writeFileSync(target, "{not json");
  const broken = readTranscriptChanges(target, doc, "safe");
  assert.equal(broken.status, "rejected");
  assert.match(broken.reason, /invalid transcript json/i);
  assert.deepEqual(broken.toolEdits, []);
  assert.deepEqual(broken.omitGroups, []);
  assert.deepEqual(broken.restoreGroups, []);
  assert.deepEqual(broken.notes, []);
});

test("adoptTranscript skips read+parse+hash when the recorded post-write stat matches", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const target = writeEdited(dir, doc);
  const stat = fs.statSync(target);
  const writtenStat = { size: stat.size, mtimeMs: stat.mtimeMs };
  // A matching post-write signature short-circuits before the content hash, so
  // even a stale lastDoc reports unchanged (it proves the fast path was taken).
  const stale = { ...doc, hash: "0".repeat(64) };
  const skipped = adoptTranscript({
    path: target,
    lastDoc: stale,
    scope: "safe",
    branch,
    edits: new Map(),
    writtenStat,
  });
  assert.equal(skipped.status, "unchanged");
  assert.deepEqual(skipped.journal, []);
  // A changed file no longer matches the signature: the full comparison runs.
  const data = JSON.parse(fs.readFileSync(target, "utf8"));
  data.entries.find((row) => row.id === "t1").text = "short";
  fs.writeFileSync(target, JSON.stringify(data));
  const changed = adoptTranscript({ path: target, lastDoc: doc, scope: "safe", branch, edits: new Map(), writtenStat });
  assert.notEqual(changed.status, "unchanged");
});

test("incremental build and serialized file match a full rebuild across edits, omissions and notes", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const cache = {};
  const edits = new Map();
  const structural = { ...emptyStructural() };
  let currentBranch = branch.slice();
  let currentMessages = messages.slice();
  let counter = 0;
  const compare = (scope = "safe") => {
    const incremental = buildTranscript(currentMessages, currentBranch, edits, structural, scope, { cache });
    const full = buildTranscript(currentMessages, currentBranch, edits, structural, scope, { incremental: false });
    assert.deepEqual(incremental.entries, full.entries);
    assert.equal(incremental.hash, full.hash);
    const a = path.join(dir, `incremental-${counter}.json`);
    const b = path.join(dir, `full-${counter}.json`);
    assert.equal(writeTranscriptFile(a, incremental), writeTranscriptFile(b, full));
    assert.equal(fs.readFileSync(a, "utf8"), fs.readFileSync(b, "utf8"));
    const expected =
      JSON.stringify(
        {
          version: 1,
          scope,
          instructions: incremental.instructions,
          entries: incremental.entries,
          hash: incremental.hash,
        },
        null,
        2,
      ) + "\n";
    assert.equal(fs.readFileSync(a, "utf8"), expected);
    counter++;
    return incremental;
  };

  const first = compare();
  edits.set("t1", `${markerFor("t1")}\nshort read`);
  compare();
  const group = entry(first, "a1").group;
  structural.omitGroups = [group];
  compare();
  structural.notes = [{ id: "note:incremental", afterId: "u2", text: "remember the incremental path" }];
  compare();
  const extraUser = msg("u3", "user", "One more turn.");
  const extraAssistant = assistant("a4", [text("Done again.")], { timestamp: 9, stopReason: "stop" });
  currentBranch = [...currentBranch, extraUser, extraAssistant];
  currentMessages = currentBranch.map((row) => row.message);
  compare();
  structural.omitGroups = [];
  structural.restoreGroups = [group];
  compare();
  structural.textEdits = [{ id: "u1", replacement: "Inspect." }];
  compare("full");
});

test("adoption carries an exact inverse journal that restores the previous document", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const base = buildTranscript(messages, branch, new Map(), emptyStructural(), "full");
  const edited = copy(base);
  entry(edited, "t1").text = "short read";
  entry(edited, "u1").text = "Inspect.";
  const group = entry(base, "a1").group;
  edited.entries = edited.entries.filter((row) => row.group !== group);
  const noteIndex = edited.entries.findIndex((row) => row.id === "u2") + 1;
  edited.entries.splice(noteIndex, 0, {
    id: "note:revert",
    role: "note",
    group: "note",
    editable: true,
    text: "undo me",
  });
  const adopted = adoptTranscript({
    path: writeEdited(dir, edited),
    lastDoc: base,
    scope: "full",
    branch,
    edits: new Map(),
  });
  assert.equal(adopted.status, "changed");
  assert.ok(adopted.revert?.length, "changed adoption exposes an inverse");
  const replayed = [
    ...branch,
    ...adopted.journal.map((item) => ({ type: "custom", customType: item.entryType, data: item.payload })),
    ...adopted.revert.map((item) => ({ type: "custom", customType: item.entryType, data: item.payload })),
  ];
  const restored = buildTranscript(messages, replayed, readEdits(replayed), readStructural(replayed), "full");
  assert.deepEqual(restored.entries, base.entries);
  assert.equal(restored.hash, base.hash);

  // A later omission entry overrides an earlier restoration, so a rollback can
  // re-omit a group that an earlier adoption restored.
  const replay = readStructural([
    ...branch,
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { restoreGroups: [group] } },
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { omitGroups: [group] } },
  ]);
  assert.deepEqual(replay.omitGroups, [group]);
  assert.deepEqual(replay.restoreGroups, []);
});

test("cache-aware edit timing defers large warm-cache breaks and applies on cold or small suffixes", () => {
  const row = (id, body) => ({ id, role: "toolResult", group: `g:${id}`, editable: true, tool: "read", text: body });
  const doc = (entries) => ({ version: 1, scope: "safe", instructions: "x", entries, hash: "" });
  const changes = (extra) => ({
    status: "changed",
    toolEdits: [],
    omitGroups: [],
    restoreGroups: [],
    notes: [],
    textEdits: [],
    notesChanged: false,
    noteDrops: [],
    ...extra,
  });
  const warm = {
    model: "test/model",
    lastModel: "test/model",
    lastRequestAt: 1_000,
    now: 2_000,
    inputCost: 1,
    cacheReadCost: 0.1,
  };
  const edited = { toolEdits: [{ id: "t1", replacement: "[FH t1; recall]\nshort" }] };
  const longTail = [row("t1", "x".repeat(400))];
  for (let index = 0; index < 10; index++) longTail.push(row(`e${index}`, "y".repeat(20_000)));
  const deferred = cacheEditDecision({ doc: doc(longTail), changes: changes(edited), ...warm });
  assert.equal(deferred.apply, false);
  assert.equal(deferred.reason, "deferred");
  assert.ok(deferred.breakEvenCalls > 10);
  assert.ok(deferred.tailTokens > 8_192);
  assert.equal(
    cacheEditDecision({ doc: doc(longTail), changes: changes(edited), ...warm, lastModel: "other/model" }).reason,
    "cold-cache",
  );
  assert.equal(
    cacheEditDecision({ doc: doc(longTail), changes: changes(edited), ...warm, lastRequestAt: 0, now: 6 * 60 * 1000 })
      .apply,
    true,
  );
  const shortSuffix = [row("t1", "x".repeat(400)), row("e0", "y".repeat(20_000))];
  assert.equal(cacheEditDecision({ doc: doc(shortSuffix), changes: changes(edited), ...warm }).reason, "last-8k");
  const cheapBreak = [row("t1", "x".repeat(40_000)), row("e0", "y".repeat(400))];
  assert.equal(cacheEditDecision({ doc: doc(cheapBreak), changes: changes(edited), ...warm }).reason, "break-even");
  const priced = cacheEditDecision({
    doc: doc(longTail),
    changes: changes(edited),
    ...warm,
    inputCost: 2,
    cacheReadCost: 0.5,
  });
  assert.equal(priced.ratio, 0.25);
  assert.equal(priced.apply, false);
  const restored = cacheEditDecision({ doc: doc(longTail), changes: changes({ restoreGroups: ["g:t1"] }), ...warm });
  assert.equal(restored.apply, false);
  assert.equal(restored.breakEvenCalls, Infinity);
});

test("cache-aware decision prices the rebuild with cacheWrite, extends the horizon with requests, and falls back to relative defaults", () => {
  const row = (id, body) => ({ id, role: "toolResult", group: `g:${id}`, editable: true, tool: "read", text: body });
  const doc = (entries) => ({ version: 1, scope: "safe", instructions: "x", entries, hash: "" });
  const changes = (extra) => ({
    status: "changed",
    toolEdits: [],
    omitGroups: [],
    restoreGroups: [],
    notes: [],
    textEdits: [],
    notesChanged: false,
    noteDrops: [],
    ...extra,
  });
  const warm = { model: "test/model", lastModel: "test/model", lastRequestAt: 1_000, now: 2_000 };
  const edited = { toolEdits: [{ id: "t1", replacement: "[FH t1; recall]\nshort" }] };
  // About 10k stale tokens, then a 40k-token tail that a warm rebuild must re-write.
  const entries = [row("t1", "x".repeat(40_000)), row("e0", "y".repeat(160_000))];
  const priced = { inputCost: 5, cacheReadCost: 0.5, cacheWriteCost: 6.25 };
  const tenRequests = cacheEditDecision({ doc: doc(entries), changes: changes(edited), ...warm, ...priced });
  assert.equal(tenRequests.apply, false, "a payback of about 46 requests does not pay within the ten-request floor");
  assert.equal(tenRequests.reason, "deferred");
  assert.equal(tenRequests.priceSource, "model");
  assert.equal(tenRequests.expectedRemainingRequests, 10);
  assert.ok(
    tenRequests.breakEvenCalls > 40 && tenRequests.breakEvenCalls < 50,
    `breakEven ${tenRequests.breakEvenCalls}`,
  );
  const longSession = cacheEditDecision({
    doc: doc(entries),
    changes: changes(edited),
    ...warm,
    ...priced,
    requestsSoFar: 500,
  });
  assert.equal(longSession.apply, true, "the capped 100-request horizon still repays the ~46-request rebuild");
  assert.equal(longSession.reason, "break-even");
  // MAX_HORIZON_REQUESTS = 100 caps the horizon even in very long sessions.
  assert.equal(longSession.expectedRemainingRequests, 100);
  // No write premium: the rebuild is priced at the input price, which is cheaper than cacheWrite 6.25.
  const noPremium = cacheEditDecision({
    doc: doc(entries),
    changes: changes(edited),
    ...warm,
    inputCost: 5,
    cacheReadCost: 0.5,
  });
  assert.equal(noPremium.priceSource, "model");
  assert.ok(noPremium.breakEvenCalls < tenRequests.breakEvenCalls);
  // Unpriced models use the relative defaults; the decision is still made, never shown as dollars.
  const unpriced = cacheEditDecision({ doc: doc(entries), changes: changes(edited), ...warm });
  assert.equal(unpriced.priceSource, "default");
  assert.equal(unpriced.expectedRemainingRequests, 10);
});

test("cache-aware decision honors a longer warm window and append-only context", () => {
  const row = (id, body) => ({ id, role: "toolResult", group: `g:${id}`, editable: true, tool: "read", text: body });
  const doc = (entries) => ({ version: 1, scope: "safe", instructions: "x", entries, hash: "" });
  const changes = (extra) => ({
    status: "changed",
    toolEdits: [],
    omitGroups: [],
    restoreGroups: [],
    notes: [],
    textEdits: [],
    notesChanged: false,
    noteDrops: [],
    ...extra,
  });
  const entries = [row("t1", "x".repeat(400))];
  for (let index = 0; index < 10; index++) entries.push(row(`e${index}`, "y".repeat(20_000)));
  const edited = { toolEdits: [{ id: "t1", replacement: "[FH t1; recall]\nshort" }] };
  const base = { model: "anthropic/claude", lastModel: "anthropic/claude", lastRequestAt: 1_000 };
  const tenMinutesLater = 1_000 + 10 * 60 * 1000;

  // Default 5-minute window: ten minutes later the cache is cold, so the edit applies.
  const expired = cacheEditDecision({
    doc: doc(entries),
    changes: changes(edited),
    ...base,
    now: tenMinutesLater,
  });
  assert.equal(expired.cold, true);
  assert.equal(expired.reason, "cold-cache");
  assert.equal(expired.apply, true);

  // Keepalive-style 60-minute window: still warm at ten minutes, so the costly edit defers.
  const keepalive = cacheEditDecision({
    doc: doc(entries),
    changes: changes(edited),
    ...base,
    now: tenMinutesLater,
    warmWindowMs: 3_600_000,
  });
  assert.equal(keepalive.cold, false);
  assert.equal(keepalive.apply, false);
  assert.equal(keepalive.reason, "deferred");

  // Append-only context defers warm prefix mutations when not under pressure, even
  // when the edit would pay back within the horizon or the tail is small.
  const payingEntries = [row("t1", "x".repeat(40_000)), row("e0", "y".repeat(80_000))];
  const paying = { ...base, requestsSoFar: 500, now: 2_000 };
  assert.equal(cacheEditDecision({ doc: doc(payingEntries), changes: changes(edited), ...paying }).apply, true);
  const appendOnlyWarm = cacheEditDecision({
    doc: doc(payingEntries),
    changes: changes(edited),
    ...paying,
    appendOnly: true,
  });
  assert.equal(appendOnlyWarm.cold, false);
  assert.equal(appendOnlyWarm.apply, false);
  assert.equal(appendOnlyWarm.reason, "deferred");
  const shortTail = [row("t1", "x".repeat(400)), row("e0", "y".repeat(400))];
  assert.equal(
    cacheEditDecision({
      doc: doc(shortTail),
      changes: changes(edited),
      ...base,
      now: 2_000,
      appendOnly: true,
    }).apply,
    false,
    "append-only also defers a small tail while warm",
  );

  // A cold cache has no warm prefix to break, so append-only allows the edit.
  const appendOnlyCold = cacheEditDecision({
    doc: doc(entries),
    changes: changes(edited),
    ...paying,
    lastModel: "other/model",
    appendOnly: true,
  });
  assert.equal(appendOnlyCold.cold, true);
  assert.equal(appendOnlyCold.apply, true);
  assert.equal(appendOnlyCold.reason, "cold-cache");
});

test("cache-aware tail excludes what the same batch removes, and keeps the replacement that is rewritten", () => {
  const row = (id, body) => ({ id, role: "toolResult", group: `g:${id}`, editable: true, tool: "read", text: body });
  const doc = (entries) => ({ version: 1, scope: "safe", instructions: "x", entries, hash: "" });
  const changes = (extra) => ({
    status: "changed",
    toolEdits: [],
    omitGroups: [],
    restoreGroups: [],
    notes: [],
    textEdits: [],
    notesChanged: false,
    noteDrops: [],
    ...extra,
  });
  const warm = { model: "test/model", lastModel: "test/model", lastRequestAt: 1_000, now: 2_000 };
  const entries = [row("t1", "x".repeat(40_000)), row("e0", "y".repeat(40_000)), row("e1", "z".repeat(4_000))];
  const batch = changes({
    toolEdits: [
      { id: "t1", replacement: "[FH t1; recall]" },
      { id: "e0", replacement: "[FH e0; recall]" },
    ],
  });
  const decision = cacheEditDecision({ doc: doc(entries), changes: batch, ...warm });
  // e1 (1000 tokens) plus t1 and e0's 4-token replacements; removed tokens are not re-written.
  assert.equal(decision.tailTokens, 1_008);
  assert.equal(decision.apply, true);
  assert.equal(decision.removedTokens, 9_996 + 9_996);
});

test("a positional omission cannot delete OMP's notebook after its context rebuild", (t) => {
  const original = msg("u1", "user", "first");
  const transient = { role: "user", content: "a host message with no branch identity" };
  const branch = [original];
  const doc = buildTranscript([original.message, transient], branch, new Map(), emptyStructural(), "full");
  assert.ok(doc.entries.some((entry) => entry.group === "g:pos:1"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-notebook-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "edit.json");
  writeTranscriptFile(file, doc);
  const edited = JSON.parse(fs.readFileSync(file, "utf8"));
  edited.entries = edited.entries.filter((entry) => entry.group !== "g:pos:1");
  fs.writeFileSync(file, JSON.stringify(edited));
  assert.match(readTranscriptChanges(file, doc, "full").reason, /no stable id/);
  const rollover = { role: "compactionSummary", summary: "Context rollover" };
  const notes = { role: "custom", customType: "experimental_context_notes", content: "Saved notebook" };
  const messages = [rollover, notes, original.message];
  const omissions = { ...emptyStructural(), omitGroups: ["g:pos:1", "g:u1"] };
  assert.deepEqual(applyStructural(messages, branch, omissions), [rollover, notes]);
  assert.ok(
    !buildTranscript(messages, branch, new Map(), omissions, "full").entries.some(
      (entry) => entry.text === "Saved notebook",
    ),
  );
});

// ---- In-memory drafts and whole-group range summaries ----------------------

const branchMessages = (branch) => branch.filter((row) => row.type === "message").map((row) => row.message);
const asOverlay = (journal) =>
  journal.map((item) => ({ type: "custom", customType: item.entryType, data: item.payload }));
const noteRecord = (notes) => ({ type: "custom", customType: TRANSCRIPT_ENTRY, data: { notes } });

// u1 opens the work, a1 and a2 are complete tool turns, u3 is the active user turn.
function rangeFixture() {
  const branch = [
    msg("u1", "user", "Start the audit."),
    assistant("a1", [text("Reading the notes."), call("t1", "read")]),
    resultEntry("r1", "t1", "read", "notes " + "N".repeat(300)),
    msg("u2", "user", "Check the logs too."),
    assistant("a2", [text("Checking logs."), call("t2", "bash")]),
    resultEntry("r2", "t2", "bash", "logs " + "L".repeat(300)),
    msg("u3", "user", "Now finish and report."),
    assistant("a3", [text("Done.")], { stopReason: "stop" }),
  ];
  return { branch, messages: branchMessages(branch) };
}

function rangeOver(branch, firstGroup, lastGroup, summary = "Short.") {
  const lastDoc = buildTranscript(branchMessages(branch), branch, new Map(), readStructural(branch), "safe");
  return prepareTranscriptRange({ lastDoc, scope: "safe", branch, edits: new Map(), firstGroup, lastGroup, summary });
}

test("prepareTranscriptEdit gives in-memory drafts the file verdict, including stale and invalid drafts", (t) => {
  const dir = temporary(t);
  const { branch, messages } = fixture();
  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const draft = copy(doc);
  entry(draft, "t1").text = "short read summary";
  const valid = prepareTranscriptEdit({
    text: JSON.stringify(draft),
    lastDoc: doc,
    scope: "safe",
    branch,
    edits: new Map(),
  });
  assert.equal(valid.status, "changed", valid.reason);
  const fromFile = adoptTranscript({
    path: writeEdited(dir, draft),
    lastDoc: doc,
    scope: "safe",
    branch,
    edits: new Map(),
  });
  assert.deepEqual(valid.journal, fromFile.journal);
  assert.deepEqual(valid.revert, fromFile.revert);

  // The same valid draft is stale once the branch's tool result has moved on.
  const moved = new Map([["t1", `${markerFor("t1")}\nalready shortened`]]);
  const stale = prepareTranscriptEdit({
    text: JSON.stringify(draft),
    lastDoc: doc,
    scope: "safe",
    branch,
    edits: moved,
  });
  assert.equal(stale.status, "rejected");
  assert.match(stale.reason, /changed since the transcript was built/);

  // A draft that rewrites a read-only user message is invalid in safe scope.
  const invalid = copy(doc);
  entry(invalid, "u1").text = "Short.";
  const bad = prepareTranscriptEdit({
    text: JSON.stringify(invalid),
    lastDoc: doc,
    scope: "safe",
    branch,
    edits: new Map(),
  });
  assert.equal(bad.status, "rejected");
  assert.match(bad.reason, /read-only/);
  assert.equal(
    prepareTranscriptEdit({ text: "{not json", lastDoc: doc, scope: "safe", branch, edits: new Map() }).status,
    "rejected",
  );
});

test("prepareTranscriptRange omits an inclusive run of whole groups behind one reversible summary", () => {
  const { branch, messages } = rangeFixture();
  const before = JSON.stringify(branch);
  const range = rangeOver(branch, "g:a1", "g:a2", "Read the notes and checked the logs.");
  assert.equal(range.status, "changed", range.reason);
  assert.deepEqual(range.changes.omitGroups, ["g:a1", "g:u2", "g:a2"]);
  assert.deepEqual(
    range.journal.map((item) => item.entryType),
    [TRANSCRIPT_ENTRY],
  );
  assert.deepEqual(
    range.revert.map((item) => item.entryType),
    [TRANSCRIPT_ENTRY],
  );
  assert.equal(JSON.stringify(branch), before, "the raw branch is never rewritten");
  assert.ok(
    !JSON.stringify(range.journal).includes("N".repeat(50)),
    "the journal stores the summary, not raw tool output",
  );

  const summaryId = range.changes.notes.at(-1).id;
  const forward = [...branch, ...asOverlay(range.journal)];
  const applied = buildTranscript(messages, forward, new Map(), readStructural(forward), "safe");
  assert.deepEqual(
    applied.entries.map((row) => row.id),
    ["u1", summaryId, "u3", "a3"],
  );
  assert.equal(applied.entries[1].role, "note");
  assert.equal(applied.entries[1].text, "Read the notes and checked the logs.");
  const provider = applyStructural(messages, forward, readStructural(forward));
  assert.equal(
    provider.filter((message) => typeof message.content === "string" && message.content.startsWith("[note] ")).length,
    1,
  );

  const doc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const undone = [...forward, ...asOverlay(range.revert)];
  const restored = buildTranscript(messages, undone, new Map(), readStructural(undone), "safe");
  assert.deepEqual(restored.entries, doc.entries);
  assert.equal(restored.hash, doc.hash);
  assert.deepEqual(readStructural(undone).notes, []);
});

test("range summaries keep their ordinal place at the start or after the group before, without moving existing notes", () => {
  const { branch, messages } = rangeFixture();

  // Group-before anchor: notes on both sides of the range keep their positions.
  const middle = [
    ...branch,
    noteRecord([
      { id: "n-before", afterId: "u1", text: "keep before" },
      { id: "n-after", afterId: "u3", text: "keep after" },
    ]),
  ];
  const middleDoc = buildTranscript(messages, middle, new Map(), readStructural(middle), "safe");
  assert.deepEqual(
    middleDoc.entries.map((row) => row.id),
    ["u1", "n-before", "a1", "t1", "u2", "a2", "t2", "u3", "n-after", "a3"],
  );
  const cut = rangeOver(middle, "g:a1", "g:a2");
  assert.equal(cut.status, "changed", cut.reason);
  const cutBranch = [...middle, ...asOverlay(cut.journal)];
  const cutDoc = buildTranscript(messages, cutBranch, new Map(), readStructural(cutBranch), "safe");
  assert.deepEqual(
    cutDoc.entries.map((row) => row.id),
    ["u1", "n-before", cut.changes.notes.at(-1).id, "u3", "n-after", "a3"],
  );
  const back = [...cutBranch, ...asOverlay(cut.revert)];
  assert.deepEqual(buildTranscript(messages, back, new Map(), readStructural(back), "safe").entries, middleDoc.entries);
  assert.deepEqual(readStructural(back).notes, readStructural(middle).notes);

  // Beginning anchor: a note that opens the transcript stays first.
  const head = [...branch, noteRecord([{ id: "n-start", afterId: null, text: "keep first" }])];
  const headDoc = buildTranscript(messages, head, new Map(), readStructural(head), "safe");
  assert.deepEqual(
    headDoc.entries.map((row) => row.id),
    ["n-start", "u1", "a1", "t1", "u2", "a2", "t2", "u3", "a3"],
  );
  const opening = rangeOver(head, "g:u1", "g:a1");
  assert.equal(opening.status, "changed", opening.reason);
  assert.equal(opening.changes.notes.at(-1).afterId, null);
  const openingBranch = [...head, ...asOverlay(opening.journal)];
  const openingDoc = buildTranscript(messages, openingBranch, new Map(), readStructural(openingBranch), "safe");
  assert.deepEqual(
    openingDoc.entries.map((row) => row.id),
    ["n-start", opening.changes.notes.at(-1).id, "u2", "a2", "t2", "u3", "a3"],
  );
});

test("range summaries refuse existing notes inside the range or anchored to its last entry", () => {
  const { branch } = rangeFixture();
  const inside = rangeOver(
    [...branch, noteRecord([{ id: "n-inside", afterId: "u2", text: "inside" }])],
    "g:a1",
    "g:a2",
  );
  assert.equal(inside.status, "rejected");
  assert.match(inside.reason, /note/);
  const tail = rangeOver([...branch, noteRecord([{ id: "n-tail", afterId: "t2", text: "tail" }])], "g:a1", "g:a2");
  assert.equal(tail.status, "rejected");
  assert.match(tail.reason, /note/);
});

test("range summaries fail closed on the active turn, images, signed reasoning, broken tool pairs and native rows", () => {
  const { branch } = rangeFixture();
  const swap = (id, make) => branch.map((row) => (row.id === id ? make() : row));

  // The latest user turn and everything after it are protected.
  assert.match(rangeOver(branch, "g:a2", "g:u3").reason, /current user turn/);
  assert.match(rangeOver(branch, "g:u3", "g:u3").reason, /current user turn/);

  // Images are never reduced to summary text.
  const imaged = swap("u2", () =>
    msg("u2", "user", [text("Check the logs too."), { type: "image", data: "aGVsbG8=", mimeType: "image/png" }]),
  );
  assert.match(rangeOver(imaged, "g:u2", "g:u2").reason, /image/);

  // Signed reasoning is protected.
  const signed = swap("a2", () =>
    assistant("a2", [
      { type: "thinking", thinking: "private", thinkingSignature: "sig" },
      text("Checking logs."),
      call("t2", "bash"),
    ]),
  );
  assert.match(rangeOver(signed, "g:a2", "g:a2").reason, /signed|thinking/);

  // A call without its result, and a result without its call, cannot be cut out.
  const partial = swap("a2", () => assistant("a2", [text("Checking logs."), call("t2", "bash"), call("t4", "grep")]));
  assert.match(rangeOver(partial, "g:a2", "g:a2").reason, /partial/);
  const orphan = [...branch.slice(0, 3), resultEntry("rx", "tx", "read", "orphan output"), ...branch.slice(3)];
  assert.match(rangeOver(orphan, "g:tx", "g:tx").reason, /orphan/);

  // Native compaction rows cannot be crossed; one outside the range does not block it.
  const compacted = [
    ...branch.slice(0, 4),
    { type: "compaction", summary: "older turns", firstKeptEntryId: "u2", tokensBefore: 12000 },
    ...branch.slice(4),
  ];
  assert.match(rangeOver(compacted, "g:a1", "g:a2").reason, /native/);
  const preceded = [
    { type: "compaction", summary: "older turns", firstKeptEntryId: "u1", tokensBefore: 12000 },
    ...branch,
  ];
  assert.equal(rangeOver(preceded, "g:a1", "g:a2").status, "changed");
});

test("range summaries reject stale, omitted, unknown and positional group ids", () => {
  const { branch, messages } = rangeFixture();
  assert.match(rangeOver(branch, "g:ghost", "g:a2").reason, /Unknown group/);

  const omittedDoc = buildTranscript(
    messages,
    branch,
    new Map(),
    { ...emptyStructural(), omitGroups: ["g:a1"] },
    "safe",
  );
  const omitted = prepareTranscriptRange({
    lastDoc: omittedDoc,
    scope: "safe",
    branch,
    edits: new Map(),
    firstGroup: "g:a1",
    lastGroup: "g:a2",
    summary: "Short.",
  });
  assert.equal(omitted.status, "rejected");
  assert.match(omitted.reason, /omitted/);

  const staleDoc = buildTranscript(messages, branch, new Map(), emptyStructural(), "safe");
  const stale = prepareTranscriptRange({
    lastDoc: staleDoc,
    scope: "safe",
    branch,
    edits: new Map([["t2", `${markerFor("t2")}\nlogs`]]),
    firstGroup: "g:a2",
    lastGroup: "g:a2",
    summary: "Short.",
  });
  assert.equal(stale.status, "rejected");
  assert.match(stale.reason, /changed since the transcript was built/);

  const hostMessages = [
    messages[0],
    { role: "user", content: "a host message with no branch identity" },
    ...messages.slice(1),
  ];
  const hostDoc = buildTranscript(hostMessages, branch, new Map(), emptyStructural(), "safe");
  assert.ok(hostDoc.entries.some((row) => row.group === "g:pos:1"));
  const positional = prepareTranscriptRange({
    lastDoc: hostDoc,
    scope: "safe",
    branch,
    edits: new Map(),
    firstGroup: "g:pos:1",
    lastGroup: "g:a1",
    summary: "Short.",
  });
  assert.equal(positional.status, "rejected");
  assert.match(positional.reason, /positional/);
});

test("range summaries must be non-empty, shorter than what they replace, and ordered", () => {
  const { branch } = rangeFixture();
  assert.match(rangeOver(branch, "g:a1", "g:a2", "   ").reason, /empty/);
  assert.match(rangeOver(branch, "g:a1", "g:a2", "x".repeat(5000)).reason, /shorter/);
  assert.match(rangeOver(branch, "g:a2", "g:a1").reason, /reversed/);
});

test("range summaries never split a group with a note between its entries", () => {
  const { branch } = rangeFixture();
  const split = rangeOver([...branch, noteRecord([{ id: "n-split", afterId: "a1", text: "split" }])], "g:a1", "g:a2");
  assert.equal(split.status, "rejected");
  assert.match(split.reason, /whole groups/);
});

test("committed overlay transactions replay through readStructural and their settle markers add nothing", () => {
  const { branch, messages } = rangeFixture();
  const range = rangeOver(branch, "g:a1", "g:a2", "Read the notes and checked the logs.");
  assert.equal(range.status, "changed", range.reason);
  const staged = stageTranscriptTransaction("range-test", { journal: range.journal, revert: range.revert });
  const committed = [...branch, { type: "custom", customType: staged.entry.entryType, data: staged.entry.payload }];
  const marker = settleTranscriptTransaction("range-test", staged.id);
  const settled = [...committed, { type: "custom", customType: marker.entryType, data: marker.payload }];
  assert.deepEqual(readStructural(committed).omitGroups, ["g:a1", "g:u2", "g:a2"]);
  assert.deepEqual(readStructural(settled), readStructural(committed));
  const applied = buildTranscript(messages, settled, new Map(), readStructural(settled), "safe");
  assert.deepEqual(
    applied.entries.map((row) => row.id),
    ["u1", range.changes.notes.at(-1).id, "u3", "a3"],
  );
});

test("full-scope note reordering under the same anchor persists through journal replay", () => {
  const u1 = msg("u1", "user", "hello");
  const a1 = msg("a1", "assistant", "world");
  const branch = [
    u1,
    a1,
    noteRecord([
      { id: "note:first", afterId: "u1", text: "First note" },
      { id: "note:second", afterId: "u1", text: "Second note" },
    ]),
  ];
  const messages = [u1.message, a1.message];
  const doc = buildTranscript(messages, branch, new Map(), readStructural(branch), "full");
  assert.deepEqual(
    doc.entries.map((row) => row.id),
    ["u1", "note:first", "note:second", "a1"],
  );
  const reordered = {
    ...doc,
    entries: [doc.entries[0], doc.entries[2], doc.entries[1], doc.entries[3]],
  };
  const adopted = prepareTranscriptEdit({
    text: JSON.stringify(reordered),
    lastDoc: doc,
    messages,
    branch,
    edits: new Map(),
    structural: readStructural(branch),
    scope: "full",
  });
  assert.equal(adopted.status, "changed", adopted.reason);
  const nextBranch = [
    ...branch,
    ...adopted.journal.map((entry) => ({ type: "custom", customType: entry.entryType, data: entry.payload })),
  ];
  const rebuilt = buildTranscript(messages, nextBranch, new Map(), readStructural(nextBranch), "full");
  assert.deepEqual(
    rebuilt.entries.map((row) => row.id),
    ["u1", "note:second", "note:first", "a1"],
  );
});

test("duplicate copies of an existing note id are rejected", () => {
  const u1 = msg("u1", "user", "hello");
  const branch = [u1, noteRecord([{ id: "note:dup", afterId: "u1", text: "Original" }])];
  const doc = buildTranscript([u1.message], branch, new Map(), readStructural(branch), "full");
  const dupDoc = {
    ...doc,
    entries: [...doc.entries, { ...doc.entries[1], text: "Copy" }],
  };
  const planned = prepareTranscriptEdit({
    text: JSON.stringify(dupDoc),
    lastDoc: doc,
    messages: [u1.message],
    branch,
    edits: new Map(),
    structural: readStructural(branch),
    scope: "full",
  });
  assert.equal(planned.status, "rejected");
  assert.match(planned.reason, /reuses an id/);
});

test("cacheEditDecision does not pull earliest index back to an unchanged early note", () => {
  const entries = [
    { id: "u1", role: "user", group: "g:u1", editable: false, text: "u1" },
    { id: "note:early", role: "note", group: "note:note:early", editable: true, text: "keep me" },
    { id: "t1", role: "toolResult", group: "g:t1", editable: true, tool: "read", text: "x".repeat(40_000) },
    { id: "u2", role: "user", group: "g:u2", editable: false, text: "u2" },
  ];
  const doc = { version: 1, scope: "safe", instructions: "x", entries, hash: "" };
  const decision = cacheEditDecision({
    doc,
    changes: {
      status: "changed",
      toolEdits: [],
      omitGroups: [],
      restoreGroups: [],
      notes: [
        { id: "note:early", afterId: "u1", text: "keep me" },
        { id: "note:late", afterId: "u2", text: "added at end" },
      ],
      textEdits: [],
      notesChanged: true,
      noteDrops: [],
    },
    model: "test/model",
    lastModel: "test/model",
    lastRequestAt: 1_000,
    now: 2_000,
  });
  assert.equal(decision.tailTokens, 0, "unchanged early note must not drag the 10k-token middle entry into tailTokens");
});
