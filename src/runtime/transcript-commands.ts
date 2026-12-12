import { meterDetails } from "../resources.ts";
import { uiAvailable } from "../compat.ts";
import { choose, confirmUI, notifyUI } from "../ui.ts";
import type { State } from "../common.ts";
import { readEdits } from "../context.ts";
import { buildTranscript, readStructural, prepareTranscriptEdit, prepareTranscriptRange } from "../transcript.ts";
import type { AdoptResult, TranscriptDoc } from "../transcript.ts";
import { transcriptRecovery, rollbackTranscriptTransaction } from "../transcript-journal.ts";
import { parseCompletionCommand } from "../completion-check.ts";
import type { BaseRuntime, FileRuntime, HookCtx } from "./context.ts";
import type { createLifecycle } from "./lifecycle.ts";
import type { createTransactions } from "./transactions.ts";
import type { createTurnHooks } from "./turn-hooks.ts";

type TranscriptCommandsDeps = BaseRuntime &
  Pick<ReturnType<typeof createLifecycle>, "fileStat"> &
  Pick<
    ReturnType<typeof createTransactions>,
    "transactionOwner" | "rawMessagesFor" | "stageAndAppendTransaction" | "refreshMeasurement"
  > &
  Pick<ReturnType<typeof createTurnHooks>, "writeTranscript">;

export function createTranscriptCommands(R: TranscriptCommandsDeps) {
  const pi = R.pi;
  const completionCheck = R.completionCheck;
  const isMainAgent = R.isMainAgent;
  const rt = R.rt;
  // ---- User-invoked commands ----------------------------------------------
  function transcriptCommandGuard(s: State, ctx: HookCtx, needsEditor: boolean): string | undefined {
    if (s.profile === "off") return "Freehand is off for this session; transcript editing is unavailable.";
    if (s.transcriptBusy) return "A transcript operation is already in progress; nothing changed.";
    if (s.editsPaused) return "Context edits are paused. Run /freehand edits resume before editing the transcript.";
    if (needsEditor && typeof ctx.ui?.editor !== "function")
      return "This host has no transcript editor (ctx.ui.editor). Use native OMP editing or freehand_context transcript_export/transcript_apply instead.";
    return undefined;
  }
  // Prefill and validate against the current document. A file-based session is
  // refreshed first; tool-only sessions still get an in-memory document.
  async function editableTranscriptDoc(
    s: State,
    ctx: HookCtx,
  ): Promise<{ doc: TranscriptDoc; raw: unknown[]; file: boolean }> {
    const r = rt(s);
    const branch = ctx.sessionManager.getBranch();
    const raw = R.rawMessagesFor(s, ctx);
    if ((s.contextAccess ?? "tool") !== "tool") {
      if (r.deferred)
        throw new Error("a cache-aware transcript edit is deferred; apply it before editing the transcript");
      await R.writeTranscript(s, ctx, raw);
      if (!r.path || !r.lastDoc) throw new Error("the transcript file is unavailable in this session");
      return { doc: r.lastDoc, raw, file: true };
    }
    return {
      doc: buildTranscript(raw, branch, readEdits(branch), readStructural(branch), s.transcriptScope ?? "safe", {
        cache: r.buildCache,
      }),
      raw,
      file: false,
    };
  }
  function transcriptFileStillCurrent(r: FileRuntime): boolean {
    if (!r.path || !r.writtenStat) return true;
    const stat = R.fileStat(r.path);
    return !!stat && stat.size === r.writtenStat.size && Math.abs(stat.mtimeMs - r.writtenStat.mtimeMs) < 1;
  }
  function transcriptChangeSummary(res: AdoptResult): string {
    const changes = res.changes;
    if (!changes) return `${res.journal.length} journal record(s)`;
    const parts: string[] = [];
    if (changes.toolEdits.length) parts.push(`${changes.toolEdits.length} tool result(s)`);
    if (changes.omitGroups.length) parts.push(`omit ${changes.omitGroups.length} group(s)`);
    if (changes.restoreGroups.length) parts.push(`restore ${changes.restoreGroups.length} group(s)`);
    if (changes.notesChanged) parts.push(`${changes.notes?.length ?? 0} note(s)`);
    if (changes.textEdits?.length) parts.push(`${changes.textEdits.length} text edit(s)`);
    return parts.join(", ") || "one overlay change";
  }
  async function applyTranscriptCommand(
    s: State,
    ctx: HookCtx,
    res: AdoptResult,
    raw: readonly unknown[],
    file: boolean,
    label: string,
  ): Promise<void> {
    const { id } = await R.stageAndAppendTransaction(s, ctx, res, raw, "user");
    let warning = "";
    if (file) {
      try {
        await R.writeTranscript(s, ctx, [...raw]);
      } catch (e) {
        warning = ` The transcript file could not be rewritten: ${String(e)}.`;
      }
    }
    notifyUI(ctx, `${label} applied as one reversible transaction (${id}).${warning}`, "info");
  }
  async function transcriptEditCommand(s: State, ctx: HookCtx): Promise<unknown> {
    const guard = transcriptCommandGuard(s, ctx, true);
    if (guard) return notifyUI(ctx, guard, "warning");
    const r = rt(s);
    let prepared;
    try {
      prepared = await editableTranscriptDoc(s, ctx);
    } catch (e) {
      return notifyUI(ctx, `Transcript edit unavailable: ${String(e)}`, "warning");
    }
    const prefill = JSON.stringify(prepared.doc, null, 2);
    let text;
    try {
      text = await ctx.ui.editor?.("Freehand transcript (JSON)", prefill);
    } catch (e) {
      return notifyUI(ctx, `Transcript editor failed: ${String(e)}. Nothing changed.`, "warning");
    }
    if (text === undefined || text === null) return notifyUI(ctx, "Transcript edit cancelled; no changes.", "info");
    if (text === prefill) return notifyUI(ctx, "Transcript unchanged; no transaction recorded.", "info");
    if (!transcriptFileStillCurrent(r))
      return notifyUI(
        ctx,
        "The transcript file changed while the editor was open; nothing was applied. Re-run /freehand transcript edit.",
        "warning",
      );
    const branch = ctx.sessionManager.getBranch();
    let res: AdoptResult;
    try {
      res = prepareTranscriptEdit({
        text: String(text),
        lastDoc: prepared.doc,
        scope: s.transcriptScope ?? "safe",
        branch,
        edits: readEdits(branch),
      });
    } catch (e) {
      return notifyUI(ctx, `Transcript edit rejected: ${String(e)}. Nothing changed.`, "warning");
    }
    if (res.status !== "changed")
      return notifyUI(
        ctx,
        `Transcript edit ${res.status}${res.reason ? `: ${res.reason}` : ""}. Nothing recorded.`,
        res.status === "rejected" ? "warning" : "info",
      );
    if (
      !(await confirmUI(
        ctx,
        "Apply transcript edit",
        `${transcriptChangeSummary(res)}.\n\nApply this as one reversible transaction for subsequent requests? Original history stays unchanged.`,
      ))
    )
      return notifyUI(ctx, "Transcript edit cancelled; no changes.", "info");
    try {
      await applyTranscriptCommand(s, ctx, res, prepared.raw, prepared.file, "Transcript edit");
    } catch (e) {
      return notifyUI(ctx, `Transcript edit rejected: ${String(e)}. Nothing changed.`, "warning");
    }
  }
  function transcriptGroupChoices(doc: TranscriptDoc): { id: string; label: string }[] {
    const groups = new Map<string, { entries: number; chars: number }>();
    for (const entry of doc.entries) {
      if (entry.role === "note") continue;
      const group = groups.get(entry.group) ?? { entries: 0, chars: 0 };
      group.entries++;
      group.chars += (entry.text ?? "").length;
      groups.set(entry.group, group);
    }
    return [...groups].map(([id, group]) => ({ id, label: `${id} — ${group.entries} entry(s), ${group.chars} chars` }));
  }
  async function pickTranscriptGroup(
    ctx: HookCtx,
    title: string,
    choices: { id: string; label: string }[],
  ): Promise<string | undefined> {
    if (uiAvailable(ctx) && typeof ctx.ui.select === "function") {
      const picked = await choose(
        ctx,
        title,
        choices.map((choice) => choice.label),
      );
      return choices.find((choice) => choice.label === picked)?.id;
    }
    if (typeof ctx.ui?.input !== "function") return undefined;
    const typed = await ctx.ui.input(title, "Exact group ID");
    const id = typeof typed === "string" ? typed.trim() : "";
    if (!id) return undefined;
    if (choices.length && !choices.some((choice) => choice.id === id)) {
      notifyUI(ctx, `${id} is not one of the listed group IDs. Nothing changed.`, "warning");
      return undefined;
    }
    return id;
  }
  async function transcriptRangeSummary(ctx: HookCtx, first: string, last: string): Promise<string | undefined> {
    const title = `Summary replacing ${first} … ${last}`;
    if (typeof ctx.ui?.editor === "function") {
      const text = await ctx.ui.editor(title, "");
      return typeof text === "string" && text.trim() ? text.trim() : undefined;
    }
    if (typeof ctx.ui?.input === "function") {
      const text = await ctx.ui.input(title, "A shorter faithful summary");
      return typeof text === "string" && text.trim() ? text.trim() : undefined;
    }
    return undefined;
  }
  async function transcriptRangeCommand(s: State, ctx: HookCtx, argsText: string): Promise<unknown> {
    const guard = transcriptCommandGuard(s, ctx, false);
    if (guard) return notifyUI(ctx, guard, "warning");
    if (typeof ctx.ui?.editor !== "function" && typeof ctx.ui?.input !== "function")
      return notifyUI(
        ctx,
        "A transcript range needs an editor or text input for its summary; none is available in this host.",
        "warning",
      );
    const args = argsText.trim();
    let prepared;
    try {
      prepared = await editableTranscriptDoc(s, ctx);
    } catch (e) {
      return notifyUI(ctx, `Transcript range unavailable: ${String(e)}`, "warning");
    }
    const branch = ctx.sessionManager.getBranch();
    const choices = transcriptGroupChoices(prepared.doc);
    let first: string | undefined, last: string | undefined;
    if (args) {
      const parts = args.split(/\s+/);
      if (parts.length !== 2)
        return notifyUI(
          ctx,
          "Usage: /freehand transcript range <firstGroup> <lastGroup>. Exact group IDs only.",
          "warning",
        );
      [first, last] = parts;
      const known = new Set(choices.map((choice) => choice.id));
      for (const id of [first, last]) {
        if (!known.has(id))
          return notifyUI(
            ctx,
            `Group ${id} is not an exact group ID in the current transcript. Nothing changed.`,
            "warning",
          );
      }
    } else {
      if (!choices.length)
        return notifyUI(
          ctx,
          "No active transcript groups are available. Run a normal request first, or supply two exact group IDs.",
          "warning",
        );
      first = await pickTranscriptGroup(ctx, "First group to summarize", choices);
      if (!first) return notifyUI(ctx, "Transcript range cancelled; no changes.", "info");
      last = await pickTranscriptGroup(ctx, "Last group to summarize", choices);
      if (!last) return notifyUI(ctx, "Transcript range cancelled; no changes.", "info");
    }
    const summary = await transcriptRangeSummary(ctx, first, last);
    if (!summary) return notifyUI(ctx, "Transcript range cancelled; no summary was recorded.", "info");
    let res: AdoptResult;
    try {
      res = prepareTranscriptRange({
        lastDoc: prepared.doc,
        scope: s.transcriptScope ?? "safe",
        branch,
        edits: readEdits(branch),
        firstGroup: first,
        lastGroup: last,
        summary,
      });
    } catch (e) {
      return notifyUI(ctx, `Transcript range rejected: ${String(e)}. Nothing changed.`, "warning");
    }
    if (res.status !== "changed")
      return notifyUI(
        ctx,
        `Transcript range ${res.status}${res.reason ? `: ${res.reason}` : ""}. Nothing recorded.`,
        res.status === "rejected" ? "warning" : "info",
      );
    if (
      !(await confirmUI(
        ctx,
        "Summarize transcript range",
        `Replace ${first} … ${last} with one reversible note?\n\n${summary}\n\n${transcriptChangeSummary(res)}. Original history stays unchanged.`,
      ))
    )
      return notifyUI(ctx, "Transcript range cancelled; no changes.", "info");
    try {
      await applyTranscriptCommand(s, ctx, res, prepared.raw, prepared.file, `Transcript range ${first} … ${last}`);
    } catch (e) {
      return notifyUI(ctx, `Transcript range rejected: ${String(e)}. Nothing changed.`, "warning");
    }
  }
  async function transcriptRollbackCommand(s: State, ctx: HookCtx): Promise<unknown> {
    if (s.profile === "off")
      return notifyUI(
        ctx,
        "Freehand is off for this session; there is no transcript transaction to roll back.",
        "warning",
      );
    if (s.transcriptBusy)
      return notifyUI(ctx, "A transcript operation is already in progress; nothing changed.", "warning");
    const owner = R.transactionOwner(ctx);
    if (!owner)
      return notifyUI(ctx, "Native session identity is unavailable; no transaction can be rolled back.", "warning");
    let recovery;
    try {
      recovery = transcriptRecovery(ctx.sessionManager.getBranch(), owner);
    } catch (e) {
      return notifyUI(ctx, `Transcript recovery failed: ${String(e)}. Nothing changed.`, "warning");
    }
    if (!recovery)
      return notifyUI(ctx, "No Freehand transcript transaction is on the active branch. Nothing changed.", "info");
    if (recovery.status === "review-only")
      return notifyUI(
        ctx,
        `Transaction ${recovery.id} is review-only (${recovery.reason ?? "not reversible here"}). No automatic rollback is offered; review the branch manually.`,
        "warning",
      );
    const preview = `Status: ${recovery.status}\nTransaction: ${recovery.id}\n\nRecorded inverse:\n${JSON.stringify(recovery.inverse, null, 2)}`;
    if (
      !(await confirmUI(
        ctx,
        "Roll back transcript transaction",
        `${preview}\n\nAppend this exact inverse? Original history stays unchanged.`,
      ))
    )
      return notifyUI(ctx, "Transcript rollback cancelled; no changes.", "info");
    const entry = rollbackTranscriptTransaction(owner, recovery);
    if (!entry)
      return notifyUI(
        ctx,
        "That transaction is stale or was already rolled back in this process; nothing changed.",
        "warning",
      );
    try {
      await pi.appendEntry(entry.entryType, entry.payload);
    } catch (e) {
      return notifyUI(ctx, `Transcript rollback failed: ${String(e)}. Nothing changed.`, "warning");
    }
    const r = rt(s);
    if (r.pendingTransaction?.id === recovery.id) r.pendingTransaction = undefined;
    r.deferred = false;
    if ((s.contextAccess ?? "tool") !== "tool" && r.path) {
      try {
        await R.writeTranscript(s, ctx, R.rawMessagesFor(s, ctx));
      } catch (e) {
        return notifyUI(
          ctx,
          `Transaction ${recovery.id} was rolled back, but the transcript file could not be rewritten: ${String(e)}.`,
          "warning",
        );
      }
    }
    return notifyUI(
      ctx,
      `Transcript transaction ${recovery.id} rolled back exactly; the recorded inverse is now active.`,
      "info",
    );
  }
  async function meterDetailsCommand(s: State | undefined, ctx: HookCtx): Promise<unknown> {
    if (s) R.refreshMeasurement(s, ctx);
    return notifyUI(
      ctx,
      JSON.stringify(await meterDetails(ctx, s ? rt(s).lastMeasurement : undefined), null, 2),
      "info",
    );
  }
  async function completionCommand(ctx: HookCtx, rawArgs: string): Promise<unknown> {
    if (!isMainAgent(ctx))
      return notifyUI(ctx, "The completion check is main-session only; nothing changed.", "warning");
    const rest = rawArgs.replace(/^completion\b/i, "").trim();
    const lower = rest.toLowerCase();
    if (!rest) {
      const command = completionCheck.get(ctx);
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            enabled: !!command,
            command,
            sessionOnly: true,
            scope:
              "Main session only. Default off. Set with an explicit confirmation of the exact argv. Never saved to Freehand settings, profiles, prompts or model configuration.",
          },
          null,
          2,
        ),
        "info",
      );
    }
    if (lower === "off") {
      completionCheck.clear(ctx);
      return notifyUI(ctx, "Completion check off for this session; no validator will run on stop.", "info");
    }
    if (lower === "set" || lower.startsWith("set ")) {
      if (lower === "set")
        return notifyUI(
          ctx,
          'Usage: /freehand completion set ["command","arg",…]. The value is a JSON array of strings.',
          "warning",
        );
      let command;
      try {
        command = parseCompletionCommand(rest.slice(4).trim());
      } catch (e) {
        return notifyUI(ctx, `Completion check unchanged: ${String(e)}`, "warning");
      }
      const argv = [command.command, ...command.args];
      if (
        !(await confirmUI(
          ctx,
          "Enable completion check",
          `Enable this exact argv for this session only?\n\n${JSON.stringify(argv)}\n\nIt runs directly with no shell when the main agent stops. It is never saved and never enters Freehand's prompt or model configuration.`,
        ))
      )
        return notifyUI(ctx, "Completion check unchanged; nothing was enabled.", "info");
      try {
        completionCheck.set(ctx, command);
      } catch (e) {
        return notifyUI(ctx, `Completion check unchanged: ${String(e)}`, "warning");
      }
      return notifyUI(ctx, `Completion check enabled for this session only: ${JSON.stringify(argv)}`, "info");
    }
    return notifyUI(ctx, "Usage: /freehand completion | completion set <JSON argv> | completion off", "warning");
  }
  async function imageAttachCommand(ctx: HookCtx, rawArgs: string): Promise<unknown> {
    let pathText = rawArgs.replace(/^image attach\b/i, "").trim();
    if (!pathText) {
      if (typeof ctx.ui?.input !== "function")
        return notifyUI(
          ctx,
          "Image attach needs a path, and interactive input is unavailable. Use the native composer's image paste instead.",
          "warning",
        );
      const typed = await ctx.ui.input("Image path", "Path to the image file");
      pathText = typeof typed === "string" ? typed.trim() : "";
      if (!pathText) return notifyUI(ctx, "No image path was given; nothing attached.", "info");
    }
    if (
      !(await confirmUI(
        ctx,
        "Attach image through the native composer",
        `Paste this exact path into the OMP composer as an image attachment?\n\n${pathText}\n\nFreehand will not read the file, attach it as a model message, or change provider budgets.`,
      ))
    )
      return notifyUI(ctx, "Image attach cancelled; nothing changed.", "info");
    if (ctx.ui?.supportsEditor !== true || typeof ctx.ui.pasteToEditor !== "function")
      return notifyUI(
        ctx,
        "This host does not expose the native composer paste API (ctx.ui.supportsEditor === true and ctx.ui.pasteToEditor). Use the native image paste/composer attachment instead; Freehand did not read or attach the file.",
        "warning",
      );
    try {
      await ctx.ui.pasteToEditor(pathText);
      return notifyUI(
        ctx,
        `Image path pasted into the native OMP composer: ${pathText}. OMP owns loading, attachment and provider budgets.`,
        "info",
      );
    } catch (e) {
      return notifyUI(
        ctx,
        `The native composer did not accept the image path: ${String(e)}. Freehand did not read the file.`,
        "warning",
      );
    }
  }
  return {
    transcriptCommandGuard,
    editableTranscriptDoc,
    transcriptFileStillCurrent,
    transcriptChangeSummary,
    applyTranscriptCommand,
    transcriptEditCommand,
    transcriptGroupChoices,
    pickTranscriptGroup,
    transcriptRangeSummary,
    transcriptRangeCommand,
    transcriptRollbackCommand,
    meterDetailsCommand,
    completionCommand,
    imageAttachCommand,
  };
}
