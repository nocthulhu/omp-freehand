import { join, isAbsolute, dirname } from "node:path";

import type { ResolvedModeSettings } from "../settings.ts";
import { modelKey } from "../common.ts";
import type { Profile, State } from "../common.ts";
import { writeDescriptiveTemplate, DESCRIPTIVE_TEMPLATE_FILENAME } from "../prompt.ts";
import { sessionFileName } from "../native.ts";
import type { NativeContext, PromptTemplateBinding } from "../native.ts";
import type { BaseRuntime } from "./context.ts";

export function createMode(R: BaseRuntime) {
  const native = R.native;
  function applyMode(s: State, mode: ResolvedModeSettings) {
    s.cues = mode.cues;
    s.meter = mode.meter;
    s.contextAccess = mode.contextAccess;
    s.transcriptScope = mode.transcriptScope;
    s.compactionMode = mode.compactionMode;
    s.compactionReserve = mode.compactionReserve;
    s.promptProjectContext = mode.promptProjectContext;
    s.reminders = mode.reminders;
    s.ttsr = mode.ttsr;
    s.intentTracing = mode.intentTracing;
    s.bashOutput = mode.bashOutput;
    s.autoPrune = mode.autoPrune;
    s.meterStyle = mode.meterStyle;
    s.editTiming = mode.editTiming;
    s.mediaEdits = mode.mediaEdits;
  }
  // Build the descriptive template before any native override write. Its model
  // pattern is the full `provider/id` OMP matches against (formatModelString),
  // lowercased and therefore the longest possible substring: one model only.
  async function preparePromptTemplate(
    s: State,
    ctx: NativeContext,
    profile: Profile,
  ): Promise<{ template: PromptTemplateBinding | null; reason?: string }> {
    if (profile === "off") return { template: null, reason: "profile off" };
    if (s.promptMode !== "descriptive") return { template: null, reason: `promptMode=${s.promptMode}` };
    const pattern = modelKey(ctx)?.toLowerCase();
    if (!pattern) return { template: null, reason: "model identity unavailable" };
    let location;
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.() ?? ctx.localProtocolOptions?.getSessionId?.() ?? "session";
      location = await native.resolveTranscript(ctx, sessionId);
    } catch (e) {
      return { template: null, reason: `transcript location unavailable: ${String(e)}` };
    }
    const dir = location.root ?? (isAbsolute(location.path) ? dirname(location.path) : null);
    if (!dir || !isAbsolute(dir)) return { template: null, reason: "transcript location is not absolute" };
    const path = join(
      dir,
      location.root ? sessionFileName(ctx, DESCRIPTIVE_TEMPLATE_FILENAME) : DESCRIPTIVE_TEMPLATE_FILENAME,
    );
    try {
      writeDescriptiveTemplate(path, {
        transcriptPath: s.contextAccess === "tool" ? null : location.address,
        contextAccess: s.contextAccess ?? "tool",
        meter: !!s.meter,
        projectContext: s.promptProjectContext !== false,
        skills: s.skillMode,
        transcriptScope: s.transcriptScope,
      });
    } catch (e) {
      return { template: null, reason: `template write failed: ${String(e)}` };
    }
    return { template: { pattern, path } };
  }
  function promptRouting(s: State): string {
    if (s.promptTemplate) return `native template (${s.promptTemplate.pattern})`;
    return `per-turn replacement${s.promptTemplateReason ? ` (${s.promptTemplateReason})` : ""}`;
  }
  // Reconcile the plugin's session-only native overrides with the current
  // state. Failures are recorded for status/doctor and never thrown into a hook.
  async function syncNative(s: State, ctx: NativeContext, profile = s.profile) {
    const prepared = await preparePromptTemplate(s, ctx, profile);
    try {
      const state = {
        profile,
        compactionMode: s.compactionMode ?? "native",
        compactionReserve: s.compactionReserve ?? 95,
        skillMode: s.skillMode,
        reminders: s.reminders ?? "native",
        ttsr: s.ttsr ?? "native",
        intentTracing: s.intentTracing ?? "native",
        bashOutput: s.bashOutput ?? "native",
        autoPrune: s.autoPrune ?? "native",
        promptTemplate: prepared.template,
      };
      const report = await native.sync(ctx, state);
      s.nativeStatus = {
        available: report.available,
        ...(report.reason ? { reason: report.reason } : {}),
        applied: report.applied,
        cleared: report.cleared,
        ...(report.compaction ? { compaction: report.compaction } : {}),
      };
      if (prepared.template && report.available && report.applied.includes("systemPromptTemplates")) {
        s.promptTemplate = prepared.template;
        s.promptTemplateReason = undefined;
      } else {
        s.promptTemplate = null;
        s.promptTemplateReason = prepared.template
          ? (report.reason ??
            (report.available ? "systemPromptTemplates override was not applied" : "native settings unavailable"))
          : prepared.reason;
      }
    } catch (e) {
      s.nativeStatus = { available: false, reason: String(e), applied: [], cleared: [] };
      s.promptTemplate = null;
      s.promptTemplateReason = prepared.template ? `native sync failed: ${String(e)}` : prepared.reason;
    }
  }
  async function clearNative(s: State, ctx: NativeContext) {
    try {
      await native.clear(ctx);
    } catch {
      /* session-scoped overrides die with the session */
    }
    s.nativeStatus = undefined;
    s.promptTemplate = null;
    s.promptTemplateReason = "session-only native overrides cleared";
  }
  return { applyMode, preparePromptTemplate, promptRouting, syncNative, clearNative };
}
