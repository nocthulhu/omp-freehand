import assert from "node:assert/strict";
import test from "node:test";

import { BATCH_ENTRY, ENTRY } from "../src/common.ts";
import { readEdits, scanContextBranch } from "../src/context.ts";
import { TRANSCRIPT_ENTRY } from "../src/transcript.ts";
import {
  TRANSCRIPT_TRANSACTION_ENTRY,
  rollbackTranscriptTransaction,
  releaseRollbackEmission,
  settleTranscriptTransaction,
  stageTranscriptTransaction,
  transcriptOverlayRecords,
  transcriptRecovery,
  transcriptTransactionParts,
} from "../src/transcript-journal.ts";

const OWNER = "session-a";
const OTHER = "session-b";
let sequence = 0;

const custom = (customType, data) => ({ type: "custom", id: `c${++sequence}`, parentId: null, customType, data });
const message = () => ({
  type: "message",
  id: `m${++sequence}`,
  parentId: null,
  message: { role: "user", content: [{ type: "text", text: "hi" }] },
});
const boundary = (type) => ({ type, id: `k${++sequence}`, parentId: null });
const change = (id, replacement) => ({ entryType: BATCH_ENTRY, payload: { edits: [{ id, replacement }] } });
const asEntry = (record) => custom(record.entryType, record.payload);
const commitOf = (tx) => asEntry(tx.entry);
const settleOf = (owner, id) => asEntry(settleTranscriptTransaction(owner, id));
const overlayOf = (branch) => [...readEdits(branch)];
const reload = (value) => JSON.parse(JSON.stringify(value));

test("ordinary entries and direct overlay records pass through the adapter unchanged", () => {
  const direct = custom(BATCH_ENTRY, { edits: [{ id: "r1", replacement: "short" }] });
  const plain = message();
  assert.equal(transcriptTransactionParts(direct), undefined);
  assert.equal(transcriptTransactionParts(plain), undefined);
  const records = transcriptOverlayRecords(direct);
  assert.equal(records.length, 1);
  assert.equal(records[0], direct);
  assert.equal(transcriptOverlayRecords(plain)[0], plain);
});

test("direct set and delete records keep their replay order", () => {
  const branch = [
    custom(ENTRY, { id: "r1", replacement: "first" }),
    custom(BATCH_ENTRY, {
      edits: [
        { id: "r2", replacement: "second" },
        { id: "r1", replacement: "later" },
      ],
    }),
    custom(BATCH_ENTRY, { edits: [{ id: "r2", replacement: null }] }),
  ];
  assert.deepEqual(overlayOf(branch), [["r1", "later"]]);
});

test("a commit projects only its forward records, as a single entry", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  assert.equal(tx.entry.entryType, TRANSCRIPT_TRANSACTION_ENTRY);
  const commit = commitOf(tx);
  assert.deepEqual(transcriptOverlayRecords(commit), [
    { type: "custom", customType: BATCH_ENTRY, data: { edits: [{ id: "r1", replacement: "summary" }] } },
  ]);
  assert.deepEqual(overlayOf([commit]), [["r1", "summary"]]);
  assert.deepEqual([...scanContextBranch([commit], new Map(), true).edits], [["r1", "summary"]]);
});

test("rollback re-applies the recorded inverse and restores the exact prior overlay", () => {
  const before = custom(BATCH_ENTRY, { edits: [{ id: "r1", replacement: "old" }] });
  const tx = stageTranscriptTransaction(OWNER, {
    journal: [change("r1", "new"), change("r2", "added")],
    revert: [change("r1", "old"), change("r2", null)],
  });
  const commit = commitOf(tx);
  const pending = transcriptRecovery([before, commit], OWNER);
  assert.equal(pending.status, "pending");
  assert.deepEqual(overlayOf([before, commit]), [
    ["r1", "new"],
    ["r2", "added"],
  ]);
  const rollback = rollbackTranscriptTransaction(OWNER, pending);
  assert.ok(rollback);
  assert.deepEqual(overlayOf([before, commit, asEntry(rollback)]), [["r1", "old"]]);
});

test("an envelope with a malformed inverse applies nothing, forward records included", () => {
  const forged = {
    version: 1,
    kind: "commit",
    id: "forged-commit",
    owner: OWNER,
    journal: [change("r1", "summary")],
    revert: [
      { entryType: TRANSCRIPT_TRANSACTION_ENTRY, payload: { version: 1, kind: "settle", id: "x", owner: OWNER } },
    ],
  };
  const entry = custom(TRANSCRIPT_TRANSACTION_ENTRY, forged);
  assert.deepEqual(transcriptTransactionParts(entry), []);
  assert.deepEqual(overlayOf([entry]), []);
});

test("same-branch resume reports pending, then accepted once the same owner settles it", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const branch = [message(), commitOf(tx)];
  const pending = transcriptRecovery(reload(branch), OWNER);
  assert.equal(pending.id, tx.id);
  assert.equal(pending.status, "pending");
  assert.deepEqual(pending.inverse, [change("r1", null)]);
  const accepted = transcriptRecovery([...reload(branch), settleOf(OWNER, tx.id)], OWNER);
  assert.equal(accepted.id, tx.id);
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(accepted.inverse, pending.inverse);
});

test("the latest accepted transaction can still be undone manually", () => {
  const before = custom(BATCH_ENTRY, { edits: [{ id: "r1", replacement: "old" }] });
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "new")], revert: [change("r1", "old")] });
  const branch = [before, commitOf(tx), settleOf(OWNER, tx.id)];
  const recovery = transcriptRecovery(branch, OWNER);
  assert.equal(recovery.status, "accepted");
  const rollback = rollbackTranscriptTransaction(OWNER, recovery);
  assert.ok(rollback);
  assert.deepEqual(overlayOf([...branch, asEntry(rollback)]), [["r1", "old"]]);
});

test("another owner's transaction is review-only here and cannot be rolled back", () => {
  const tx = stageTranscriptTransaction(OTHER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const branch = [commitOf(tx)];
  const review = transcriptRecovery(branch, OWNER);
  assert.equal(review.id, tx.id);
  assert.equal(review.status, "review-only");
  assert.equal(typeof review.reason, "string");
  assert.equal(review.inverse, undefined);
  assert.equal(rollbackTranscriptTransaction(OWNER, review), undefined);
  assert.equal(transcriptRecovery(branch, OTHER).status, "pending");
});

test("a later direct edit makes the transaction review-only, so no stale rollback is offered", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const commit = commitOf(tx);
  const laterEdits = [
    custom(BATCH_ENTRY, { edits: [{ id: "r9", replacement: "x" }] }),
    custom(TRANSCRIPT_ENTRY, { omitGroups: ["g:1"] }),
  ];
  for (const later of laterEdits) {
    for (const branch of [
      [commit, later],
      [commit, settleOf(OWNER, tx.id), later],
    ]) {
      const recovery = transcriptRecovery(branch, OWNER);
      assert.equal(recovery.id, tx.id);
      assert.equal(recovery.status, "review-only");
      assert.equal(rollbackTranscriptTransaction(OWNER, recovery), undefined);
    }
  }
});

test("settle markers count only for the same owner and transaction; other entries leave it pending", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const other = stageTranscriptTransaction(OWNER, { journal: [change("r2", "summary")], revert: [change("r2", null)] });
  const commit = commitOf(tx);
  const statusOf = (branch) => transcriptRecovery(branch, OWNER)?.status;
  assert.equal(statusOf([settleOf(OWNER, tx.id), commit]), "pending");
  assert.equal(statusOf([commit, settleOf(OTHER, tx.id)]), "pending");
  assert.equal(statusOf([commit, settleOf(OWNER, other.id)]), "pending");
  assert.equal(statusOf([commit, message(), custom("freehand-meter", { line: "meter" })]), "pending");
});

test("a rolled-back transaction is not offered again, and a later one becomes the candidate", () => {
  const first = stageTranscriptTransaction(OWNER, { journal: [change("r1", "a")], revert: [change("r1", null)] });
  const second = stageTranscriptTransaction(OWNER, { journal: [change("r2", "b")], revert: [change("r2", null)] });
  const firstCommit = commitOf(first);
  const rollback = rollbackTranscriptTransaction(OWNER, transcriptRecovery([firstCommit], OWNER));
  assert.ok(rollback);
  const rolledBack = [firstCommit, asEntry(rollback)];
  assert.equal(transcriptRecovery(rolledBack, OWNER), undefined);
  const next = transcriptRecovery([...rolledBack, commitOf(second)], OWNER);
  assert.equal(next.id, second.id);
  assert.equal(next.status, "pending");
});

test("a /clear boundary or compaction ends eligibility for earlier transactions", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const commit = commitOf(tx);
  assert.equal(transcriptRecovery([commit, boundary("reset_boundary")], OWNER), undefined);
  assert.equal(transcriptRecovery([commit, boundary("compaction")], OWNER), undefined);
  assert.equal(
    transcriptRecovery([commit, boundary("compaction"), custom(BATCH_ENTRY, { edits: [] })], OWNER),
    undefined,
  );
  assert.equal(transcriptRecovery([boundary("compaction"), commit], OWNER)?.status, "pending");
});

test("recovery depends only on the active ancestry it is given", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const active = [commitOf(tx), settleOf(OWNER, tx.id)];
  const sibling = [commitOf(tx), custom(BATCH_ENTRY, { edits: [{ id: "r1", replacement: "other" }] })];
  assert.equal(transcriptRecovery(active, OWNER).status, "accepted");
  assert.equal(transcriptRecovery(sibling, OWNER).status, "review-only");
});

test("rollback emits only for an unaltered, same-owner, not-yet-emitted candidate", () => {
  const tx = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const branch = [commitOf(tx)];
  assert.equal(
    rollbackTranscriptTransaction(OWNER, { id: tx.id, status: "pending", inverse: [change("r1", null)] }),
    undefined,
  );
  const altered = transcriptRecovery(branch, OWNER);
  altered.inverse[0].payload.edits[0].replacement = "kept";
  assert.equal(rollbackTranscriptTransaction(OWNER, altered), undefined);
  assert.equal(rollbackTranscriptTransaction(OTHER, transcriptRecovery(branch, OWNER)), undefined);
  assert.equal(rollbackTranscriptTransaction(OWNER, undefined), undefined);
  assert.ok(rollbackTranscriptTransaction(OWNER, transcriptRecovery(branch, OWNER)));
  assert.equal(rollbackTranscriptTransaction(OWNER, transcriptRecovery(branch, OWNER)), undefined);
});

test("malformed, nested, and arbitrary envelopes never reach the overlay or the recovery", () => {
  const good = stageTranscriptTransaction(OWNER, { journal: [change("r1", "summary")], revert: [change("r1", null)] });
  const malformed = [
    { version: 2, kind: "commit", id: "v2-commit", owner: OWNER, journal: [change("r1", "x")], revert: [] },
    { version: 1, kind: "unknown", id: "unknown-kind", owner: OWNER },
    {
      version: 1,
      kind: "commit",
      id: "arbitrary-type",
      owner: OWNER,
      journal: [{ entryType: "message", payload: {} }],
      revert: [change("r1", null)],
    },
    {
      version: 1,
      kind: "commit",
      id: "nested-revert",
      owner: OWNER,
      journal: [change("r1", "x")],
      revert: [{ entryType: TRANSCRIPT_TRANSACTION_ENTRY, payload: {} }],
    },
    { version: 1, kind: "commit", id: "no-owner", journal: [change("r1", "x")], revert: [] },
    { version: 1, kind: "commit", id: "empty-journal", owner: OWNER, journal: [], revert: [] },
    {
      version: 1,
      kind: "commit",
      id: "extra-key",
      owner: OWNER,
      journal: [change("r1", "x")],
      revert: [],
      extra: true,
    },
    { version: 1, kind: "rollback", id: "empty-rollback", owner: OWNER, revert: [] },
    null,
    "not-an-envelope",
  ];
  for (const data of malformed) {
    const entry = custom(TRANSCRIPT_TRANSACTION_ENTRY, data);
    assert.deepEqual(transcriptTransactionParts(entry), []);
    assert.deepEqual(transcriptOverlayRecords(entry), []);
  }
  const recovery = transcriptRecovery([commitOf(good), custom(TRANSCRIPT_TRANSACTION_ENTRY, malformed[3])], OWNER);
  assert.equal(recovery.id, good.id);
  assert.equal(recovery.status, "pending");
});

test("staging refuses arbitrary entry types, nested envelopes, empty journals and bad owners", () => {
  assert.throws(
    () => stageTranscriptTransaction(OWNER, { journal: [{ entryType: "message", payload: {} }] }),
    /overlay/,
  );
  assert.throws(() => stageTranscriptTransaction(OWNER, { journal: [] }), /overlay/);
  assert.throws(
    () =>
      stageTranscriptTransaction(OWNER, {
        journal: [change("r1", "x")],
        revert: [{ entryType: TRANSCRIPT_TRANSACTION_ENTRY, payload: {} }],
      }),
    /inverse/,
  );
  assert.throws(() => stageTranscriptTransaction("", { journal: [change("r1", "x")] }), /owner/);
});

test("structural transcript records from transcript.ts are accepted in a transaction", () => {
  const tx = stageTranscriptTransaction(OWNER, {
    journal: [{ entryType: TRANSCRIPT_ENTRY, payload: { omitGroups: ["g:1"] } }],
    revert: [{ entryType: TRANSCRIPT_ENTRY, payload: { restoreGroups: ["g:1"] } }],
  });
  assert.deepEqual(transcriptOverlayRecords(commitOf(tx)), [
    { type: "custom", customType: TRANSCRIPT_ENTRY, data: { omitGroups: ["g:1"] } },
  ]);
});

test("releaseRollbackEmission allows retrying rollback after a failed append", () => {
  const tx = stageTranscriptTransaction(OWNER, {
    journal: [change("r-retry", "short")],
    revert: [change("r-retry", null)],
  });
  const recovery = transcriptRecovery([commitOf(tx)], OWNER);
  const first = rollbackTranscriptTransaction(OWNER, recovery);
  assert.ok(first);
  assert.equal(rollbackTranscriptTransaction(OWNER, recovery), undefined);
  releaseRollbackEmission(OWNER, recovery.id);
  const retried = rollbackTranscriptTransaction(OWNER, recovery);
  assert.ok(retried);
  assert.equal(retried.payload.id, recovery.id);
});
