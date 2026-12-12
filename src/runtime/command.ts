import { unlinkSync } from "node:fs";

import {
  RULE_PRESETS,
  effectiveUi,
  resolveReminderSettings,
  parseAgentScope,
  parseModelRules,
  VERSION,
  customPresetsFromPreferences,
  formatAgentScope,
} from "../settings.ts";
import type { NativePreferences, PresetTarget, RulePreset } from "../settings.ts";
import { resetFreehandReminderState } from "../reminders.ts";
import { resourceLedger, treeResources, footer, reclaimableSummary } from "../resources.ts";
import { compatibility, uiAvailable } from "../compat.ts";
import {
  choose,
  chooseSettingsPage,
  choosePresetByGoal,
  formatNativeSettingsReview,
  confirmUI,
  controlCenter,
  notifyUI,
  refreshPulse,
  refreshStatus,
  resetUI,
} from "../ui.ts";
import { safeText } from "../format.ts";
import type { NativeSettingChange, SettingsPage } from "../ui.ts";
import type { WorkspaceTab } from "../settings-workspace.ts";
import { explainConfiguration } from "../guidance.ts";
import {
  TOOL,
  BATCH_ENTRY,
  isEffort,
  isRestricted,
  modelKey,
  effortChoices,
  effortCeilingEligible,
  readProfile,
  saveProfile,
  validateCustomTools,
} from "../common.ts";
import type { Edit, Profile, PromptMode, State, Result } from "../common.ts";
import {
  ASSISTANT_ID,
  assistantAllowed,
  assistantIdentity,
  discardTranscript,
  historySearch,
  contextGroups,
  isResult,
  readEdits,
  textOf,
} from "../context.ts";
import { readInterventionSettings } from "../interventions.ts";
import { SETTING_DOCS } from "../setting-docs.ts";
import type { DocumentedSetting, SettingDoc } from "../setting-docs.ts";
import type { BaseRuntime, HookCtx } from "./context.ts";
import type { createRouting } from "./routing.ts";
import type { createMode } from "./mode.ts";
import type { createToolProfile } from "./profile.ts";
import type { createGrants } from "./grants.ts";
import type { createLifecycle } from "./lifecycle.ts";
import type { createTranscriptCommands } from "./transcript-commands.ts";
import type { createSettingsReload } from "./settings-reload.ts";

type CommandDeps = BaseRuntime &
  Pick<
    ReturnType<typeof createRouting>,
    | "agentScopeText"
    | "effectiveAgentScope"
    | "effectiveModelRules"
    | "modelRulesLabel"
    | "pulseOptions"
    | "telemetryMode"
    | "reminderState"
    | "reminderSettingsFor"
    | "explainActive"
  > &
  Pick<ReturnType<typeof createMode>, "promptRouting" | "syncNative"> &
  Pick<ReturnType<typeof createToolProfile>, "apply"> &
  Pick<
    ReturnType<typeof createGrants>,
    | "registeredNames"
    | "dynamicStatus"
    | "nativeContextStatus"
    | "revokeDynamic"
    | "toolStatus"
    | "memoryStatus"
    | "effortStatus"
  > &
  Pick<ReturnType<typeof createLifecycle>, "scopedRows" | "sessionSnapshot" | "restoreProfile" | "retarget"> &
  Pick<
    ReturnType<typeof createTranscriptCommands>,
    | "transcriptEditCommand"
    | "transcriptRangeCommand"
    | "transcriptRollbackCommand"
    | "meterDetailsCommand"
    | "completionCommand"
    | "imageAttachCommand"
  > &
  Pick<
    ReturnType<typeof createSettingsReload>,
    | "commandDescription"
    | "reloadPluginSettings"
    | "diagnoseRules"
    | "openWorkspace"
    | "savePluginSettings"
    | "managePresetsPage"
    | "sessionPreferences"
  >;

export function createFreehandCommand(R: CommandDeps) {
  const pi = R.pi;
  const options = R.options;
  const isolatedSessions = R.isolatedSessions;
  const get = R.get;
  const sessionPresets = R.sessionPresets;
  const rt = R.rt;
  const isMainAgent = R.isMainAgent;
  const rebuildNext = R.rebuildNext;
  // /freehand agents and /freehand models: process-wide overrides that every
  // session re-resolves at its next prompt.
  async function handleRulesCommand(rawArgs: string, ctx: HookCtx, s?: State): Promise<unknown> {
    const [word, ...rest] = rawArgs.trim().split(/\s+/);
    const kind = word.toLowerCase() === "models" ? "models" : "agents";
    const value = rest.join(" ").trim();
    const prefs = await R.sessionPreferences(ctx, s);
    const live = kind === "agents" ? R.liveAgentScope : R.liveModelRules;
    const label =
      kind === "agents"
        ? formatAgentScope(R.effectiveAgentScope(prefs))
        : R.modelRulesLabel(R.effectiveModelRules(prefs));
    const usage =
      kind === "agents" ? "/freehand agents <main|all|names>[=preset],…" : "/freehand models <pattern=preset>,… | none";
    if (!value)
      return notifyUI(
        ctx,
        `Freehand ${kind}: ${label}${live !== null ? " (session command override)" : ""}. Use ${usage}; reset returns to saved settings.`,
        "info",
      );
    if (value.toLowerCase() === "reset") {
      if (kind === "agents") R.liveAgentScope = null;
      else R.liveModelRules = null;
      const saved =
        kind === "agents"
          ? formatAgentScope(R.effectiveAgentScope(prefs))
          : R.modelRulesLabel(R.effectiveModelRules(prefs));
      return notifyUI(
        ctx,
        `Freehand ${kind}: ${saved} (saved settings). Each session in this OMP process switches at its next prompt.`,
        "info",
      );
    }
    if (kind === "agents") {
      const parsed = parseAgentScope(value, customPresetsFromPreferences(prefs));
      if ("error" in parsed) return notifyUI(ctx, `Freehand agents unchanged: ${parsed.error}`, "warning");
      R.liveAgentScope = formatAgentScope(parsed);
    } else {
      const text = value.toLowerCase() === "none" ? "" : value;
      const parsed = parseModelRules(text, customPresetsFromPreferences(prefs));
      if ("error" in parsed) return notifyUI(ctx, `Freehand models unchanged: ${parsed.error}`, "warning");
      R.liveModelRules = parsed.map((rule) => `${rule.pattern}=${rule.preset}`).join(",");
    }
    const shown = kind === "agents" ? R.liveAgentScope : R.modelRulesLabel(R.effectiveModelRules(prefs));
    const warnings = await R.diagnoseRules(ctx, {
      ...prefs,
      [kind]: kind === "agents" ? R.liveAgentScope : R.liveModelRules,
    });
    return notifyUI(
      ctx,
      `Freehand ${kind}: ${shown}. Each session in this OMP process switches at its next prompt. Save it in /freehand settings advanced to keep it after restart.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
      warnings.length ? "warning" : "info",
    );
  }
  // /freehand preset <name>: this session only; beats agent and model rules.
  // auto drops the session preset and returns to the rules.
  async function handlePresetCommand(cmd: string, ctx: HookCtx, s?: State): Promise<unknown> {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (!id) return notifyUI(ctx, "Session identity unavailable; preset unchanged.", "warning");
    const custom = customPresetsFromPreferences(await R.sessionPreferences(ctx, s));
    const options_ = ["auto", ...RULE_PRESETS, ...custom.keys()];
    let name: string | undefined;
    if (cmd === "preset") {
      const rows = options_.map((value) => ({
        value,
        label: `${value} — ${value === "auto" ? "Follow the Agents and Models rules" : custom.get(value) ? `Custom preset based on ${custom.get(value)!.base}` : SETTING_DOCS.preset.choices[value as RulePreset].description}`,
      }));
      const picked = await choose(
        ctx,
        `Session preset (now ${s?.preset ?? "stock"}${sessionPresets.has(id) ? ", set for this session" : ""})`,
        rows.map((row) => row.label),
      );
      name = rows.find((row) => row.label === picked)?.value;
    } else name = cmd.slice(7).trim();
    if (!name) return;
    if (!options_.includes(name))
      return notifyUI(
        ctx,
        `Presets: ${options_.join(" | ")}. auto follows the agents/models rules. Session only; no new grants.`,
        "info",
      );
    const definition = custom.get(name);
    const detail =
      name === "auto"
        ? "Return to the preset chosen by the Agents and Models rules."
        : definition
          ? `Base preset: ${definition.base}.\n${formatNativeSettingsReview(
              { preset: definition.base },
              Object.entries(definition.overrides).map(([key, value]) => ({
                key: key as NativeSettingChange["key"],
                value: value as NativeSettingChange["value"],
              })),
            )}`
          : SETTING_DOCS.preset.choices[name as RulePreset].detail;
    if (
      cmd === "preset" &&
      !(await confirmUI(
        ctx,
        "Apply preset",
        `Apply ${name} to this session only?\n\n${detail}\n\nNo new permissions. Save it in /freehand settings advanced to keep it.`,
      ))
    )
      return;
    if (name === "auto") sessionPresets.delete(id);
    else sessionPresets.set(id, name);
    try {
      if (await R.retarget(ctx, true, true)) rebuildNext.add(id);
    } catch (e) {
      return notifyUI(ctx, `Preset failed: ${String(e)}`, "warning");
    }
    const now = get(ctx);
    return notifyUI(
      ctx,
      now
        ? `Preset ${now.preset} applied for this session (${now.profile}). No effort grant created.`
        : "This session now runs stock OMP. /freehand preset auto returns to the rules.",
      "info",
    );
  }
  const canChoose = (ctx: HookCtx) => uiAvailable(ctx) && typeof ctx.ui.select === "function";
  const canEditSettings = (ctx: HookCtx) =>
    options.nativeSettings && uiAvailable(ctx) && (typeof ctx.ui.formDialog === "function" || canChoose(ctx));
  const isConfigurationCommand = (cmd: string, ctx: HookCtx) =>
    cmd === "guide" ||
    cmd === "explain" ||
    cmd === "settings advanced" ||
    cmd === "presets" ||
    cmd === "configs" ||
    (cmd === "settings" &&
      uiAvailable(ctx) &&
      (typeof ctx.ui.custom === "function" || canChoose(ctx) || canEditSettings(ctx)));
  // Map a settings page to the workspace's initial tab. The workspace is a single overlay;
  // when its custom UI is a no-op (RPC/headless/unsupported) the caller falls back to the
  // native dialog path.
  function workspaceTabForPage(page: SettingsPage): WorkspaceTab | undefined {
    if (page === "configs" || page === "select-model" || page === "select-role") return "targets";
    if (page === "presets") return "presets";
    if (page === "advanced" || page === "explain") return "advanced";
    return undefined;
  }
  // Native dialog dispatch for one settings page. Runs only after the workspace has
  // declined (RPC/headless/no custom UI), so it never opens the workspace a second time.
  async function configurationPage(
    page: string,
    ctx: HookCtx,
    target: PresetTarget,
    prefs: NativePreferences,
    s?: State,
  ) {
    if (["presets", "configs", "select-model", "select-role"].includes(page)) {
      if (canEditSettings(ctx) && canChoose(ctx)) return R.managePresetsPage(ctx, s, page as SettingsPage, target);
      return notifyUI(
        ctx,
        "The preset manager requires a native, interactive OMP session. Saved custom presets live in the customPresets setting.",
        "info",
      );
    }
    if (page === "advanced") {
      if (canEditSettings(ctx)) return R.savePluginSettings(ctx, s);
      return notifyUI(
        ctx,
        "The saved settings editor requires a native, interactive OMP session. Use /freehand explain to see what's applied.",
        "info",
      );
    }
    if (page === "explain") {
      const active = s ? R.explainActive(s) : undefined;
      return notifyUI(ctx, explainConfiguration({ target, preferences: prefs, active }), "info");
    }
    if (!canChoose(ctx))
      return notifyUI(
        ctx,
        "The preset guide requires an interactive OMP session. Use /freehand explain to see current settings or /freehand preset <name> to try a preset.",
        "info",
      );
    const current = `${target.preset} (${target.source}${target.rule ? `: ${target.rule}` : ""})${s ? ` · tools: ${s.profile}, prompt: ${s.promptMode}` : ""}`;
    const choice = await choosePresetByGoal(ctx, current);
    if (choice) return handlePresetCommand(`preset ${choice}`, ctx, s);
  }
  async function handleConfiguration(
    cmd: string,
    ctx: HookCtx,
    target: PresetTarget,
    prefs: NativePreferences,
    s?: State,
  ) {
    if (cmd === "settings") {
      // Interactive TUI opens the unified workspace directly (targets tab). Only when it
      // declines (RPC / no custom UI) do we show the settings page chooser and its dialogs.
      if (await R.openWorkspace(ctx, s, target, "targets")) return;
      const page = canChoose(ctx) ? await chooseSettingsPage(ctx) : "advanced";
      if (!page) return;
      return configurationPage(page, ctx, target, prefs, s);
    }
    if (cmd === "configs" || cmd === "presets" || cmd === "settings advanced") {
      const page = cmd === "settings advanced" ? "advanced" : cmd;
      const initialTab = workspaceTabForPage(page as SettingsPage);
      if (
        canEditSettings(ctx) &&
        (page === "advanced" || canChoose(ctx)) &&
        (await R.openWorkspace(ctx, s, target, initialTab))
      )
        return;
      return configurationPage(page, ctx, target, prefs, s);
    }
    return configurationPage(cmd, ctx, target, prefs, s);
  }
  // A stock session has no Freehand state; configuration still works.
  async function handleStockCommand(rawArgs: string, cmd: string, ctx: HookCtx): Promise<unknown> {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (cmd === "agents" || cmd.startsWith("agents ") || cmd === "models" || cmd.startsWith("models "))
      return handleRulesCommand(rawArgs, ctx);
    if (cmd === "meter details") return R.meterDetailsCommand(undefined, ctx);
    if (cmd === "completion" || cmd.startsWith("completion ")) return R.completionCommand(ctx, rawArgs);
    if (cmd === "image attach" || cmd.startsWith("image attach ")) return R.imageAttachCommand(ctx, rawArgs);
    const stock = id ? isolatedSessions.get(id) : undefined;
    if (!stock) return notifyUI(ctx, "Freehand is not active for this agent or has not initialized.", "warning");
    if (cmd !== "status" && typeof ctx.waitForIdle === "function") await ctx.waitForIdle();
    if (!cmd && (await R.openWorkspace(ctx, undefined, stock.target, "targets"))) return;
    if (cmd === "preset" || cmd.startsWith("preset ")) return handlePresetCommand(cmd, ctx);
    if (isConfigurationCommand(cmd, ctx))
      return handleConfiguration(cmd, ctx, stock.target, stock.snapshot?.preferences ?? {});
    if (cmd === "settings reload") return R.reloadPluginSettings(ctx, undefined);
    const prefs = await R.sessionPreferences(ctx);
    const target = stock.target;
    if (cmd === "doctor" || cmd === "settings status")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            version: VERSION,
            preset: "stock",
            presetSource: target.source,
            presetRule: target.rule ?? null,
            reminderSettings: resolveReminderSettings({ ...prefs, preset: "stock" }),
            agents: formatAgentScope(R.effectiveAgentScope(prefs)),
            models: R.modelRulesLabel(R.effectiveModelRules(prefs)),
            routingWarnings: await R.diagnoseRules(ctx, prefs),
            nativeSettings: stock.snapshot ?? null,
          },
          null,
          2,
        ),
        "info",
      );
    return notifyUI(
      ctx,
      `Freehand: stock OMP for this ${ctx?.agent?.kind === "sub" ? `${ctx.agent.name ?? "sub"} agent` : "session"} (model ${modelKey(ctx) ?? "unknown"}; agents=${formatAgentScope(R.effectiveAgentScope(prefs))}; models=${R.modelRulesLabel(R.effectiveModelRules(prefs))}). Preset source: ${target.source}${target.rule ? ` (${target.rule})` : ""}. Use /freehand guide to try a preset or /freehand explain to see why.`,
      "info",
    );
  }
  const UNHANDLED = Symbol("freehand-command-unhandled");
  type CmdCtx = {
    s: State;
    ctx: HookCtx;
    cmd: string;
    rawArgs: string;
    activeTarget: PresetTarget;
    profileLocation: { path: string | null; source: string };
  };
  const handleMenuStatus = async (cc: CmdCtx) => {
    const { s, ctx, cmd, activeTarget, profileLocation } = cc;
    if (cmd === "menu") return controlCenter(ctx, (next) => handleCommand(next, ctx), s);
    if (!cmd) {
      if (uiAvailable(ctx) && typeof ctx.ui.custom === "function") {
        await ctx.waitForIdle?.();
        if (await R.openWorkspace(ctx, s, activeTarget, "targets")) return;
      }
      return controlCenter(ctx, (next) => handleCommand(next, ctx), s);
    }
    if (cmd === "status")
      return notifyUI(
        ctx,
        `Freehand ${VERSION}: ${s.profile}; preset=${s.preset ?? "inherit"}; agents=${formatAgentScope(R.effectiveAgentScope(s.nativeSettings?.preferences))}; models=${R.modelRulesLabel(R.effectiveModelRules(s.nativeSettings?.preferences))}; presetSource=${s.presetSource ?? "global"}${s.presetRule ? ` (${s.presetRule})` : ""}; prompt=${s.promptMode}; promptRouting=${R.promptRouting(s)}; skills=${s.skillMode}; reminders=${s.reminders ?? "native"}; ttsr=${s.ttsr ?? "native"}; tracing=${s.intentTracing ?? "native"}; bashOutput=${s.bashOutput ?? "native"}; autoPrune=${s.autoPrune ?? "native"}; meterStyle=${s.meterStyle ?? "percent"}; editTiming=${s.editTiming ?? "immediate"}; compaction=${s.compactionMode ?? "native"}; memory=${s.memoryMode}; telemetry=${R.telemetryMode(s)}; effort=${R.effortStatus(s, ctx).ceiling ?? "off"}; observedTurns=${s.observedTurns}; preparedBatches=${s.telemetryPrepared}; edits=${readEdits(ctx.sessionManager.getBranch()).size}; overlay=${s.editsPaused ? "paused" : "active"}; assistant=${assistantAllowed(s, ctx) ? "on" : "off"}; transcript=${s.transcript ? "open" : "none"}; file=${rt(s).pathKind ?? (s.contextAccess === "tool" ? "off" : "pending")}; tools=${pi.getActiveTools().join(", ")}`,
        "info",
      );
    if (typeof ctx?.waitForIdle === "function") await ctx.waitForIdle();
    if (cmd === "doctor")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            version: VERSION,
            preset: s.preset ?? "inherit",
            presetSource: s.presetSource ?? "global",
            presetRule: s.presetRule ?? null,
            reminderSettings: R.reminderSettingsFor(s),
            routingWarnings: await R.diagnoseRules(ctx, {
              ...s.nativeSettings?.preferences,
              agents: R.agentScopeText(s.nativeSettings?.preferences),
              models: R.liveModelRules ?? s.nativeSettings?.preferences.models ?? "",
            }),
            agents: formatAgentScope(R.effectiveAgentScope(s.nativeSettings?.preferences)),
            models: R.modelRulesLabel(R.effectiveModelRules(s.nativeSettings?.preferences)),
            compatibility: compatibility(pi, ctx),
            nativeSettings: s.nativeSettings ?? null,
            nativeOverrides: s.nativeStatus ?? null,
            freehandMode: {
              ttsr: s.ttsr ?? "native",
              intentTracing: s.intentTracing ?? "native",
              bashOutput: s.bashOutput ?? "native",
              autoPrune: s.autoPrune ?? "native",
              meterStyle: s.meterStyle ?? "percent",
              editTiming: s.editTiming ?? "immediate",
              compaction: {
                mode: s.compactionMode ?? "native",
                reserve: s.compactionReserve ?? 95,
                last: s.nativeStatus?.compaction ?? null,
              },
            },
            promptRouting: R.promptRouting(s),
            promptTemplate: s.promptTemplate ?? null,
            promptTemplateReason: s.promptTemplateReason ?? null,
            profileLocation,
            requestedLoadMode: R.registeredLoadMode,
            presentation: "not-wire-verified",
            notes: [
              "Plugin settings snapshot; restart or explicit reload after edits.",
              "Session-only native overrides are listed in nativeOverrides and restored on plugin off/shutdown.",
              "FreeHand compaction uses a fixed contextWindow-16384 token threshold and pins providers.cacheWarmingStrategy=keepalive; last-resort keeps the percent reserve; both disable idle compaction.",
              "autoPrune=off disables OMP's cache-aware stale-read and useless-result pruning; presets keep it native.",
              "Descriptive mode writes freehand-system-prompt.md in the transcript root and registers one exact provider/model pattern; a missing host registry falls back to per-turn filtering.",
              "Legacy exact-model grants stay scoped; no permissions are changed.",
              "Native Shake public editing API is not integrated.",
              "Provider and child usage can be absent.",
            ],
          },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "perf") {
      const totalCalls = Object.values(s.perf?.actions ?? {}).reduce((a, b) => a + b, 0);
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            counters: s.perf ?? {},
            usageSummary: {
              totalCalls,
              missedOpportunities: s.perf?.missedOpportunities ?? 0,
              cleanupOpportunityOpen: !!s.cleanupOpportunityOpen,
              reclaimableChars: reclaimableSummary(s).reclaimableChars,
              telemetryMode: R.telemetryMode(s),
            },
            cacheEnabled: s.uiPrefs?.promptCache !== false,
            cached: !!s.promptCache,
            scope: "Local projection work only; not model token/time savings. No polling or cached mutable journal.",
          },
          null,
          2,
        ),
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleConfigurationFamily = async (cc: CmdCtx) => {
    const { s, ctx, cmd, activeTarget, profileLocation } = cc;
    if (isConfigurationCommand(cmd, ctx))
      return handleConfiguration(cmd, ctx, activeTarget, s.nativeSettings?.preferences ?? {}, s);
    if (cmd === "settings" || cmd === "settings status") {
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            settings: s.nativeSettings ?? null,
            live: {
              preset: s.preset ?? "inherit",
              presetSource: s.presetSource ?? "global",
              presetRule: s.presetRule ?? null,
              agents: formatAgentScope(R.effectiveAgentScope(s.nativeSettings?.preferences)),
              models: R.modelRulesLabel(R.effectiveModelRules(s.nativeSettings?.preferences)),
              prompt: s.promptMode,
              tools: s.profile,
              telemetry: R.telemetryMode(s),
              interval: s.uiPrefs?.telemetryInterval ?? 8,
              pressureThreshold: s.uiPrefs?.pressureThreshold ?? 60,
              editsPaused: !!s.editsPaused,
            },
            path: profileLocation.path,
            note: "In the terminal, /freehand opens the settings workspace; /freehand menu opens the quick actions; /freehand explain shows the active settings; /freehand configure changes only this session. Use /freehand settings reload after changes made outside Freehand. Discovery changes require restart. Native settings cannot grant effort control.",
          },
          null,
          2,
        ),
        "info",
      );
    }
    if (cmd === "settings reload") return R.reloadPluginSettings(ctx, s);
    if (cmd === "preset" || cmd.startsWith("preset ")) return handlePresetCommand(cmd, ctx, s);
    if (cmd === "configure") {
      const category = await choose(ctx, "Freehand session configuration", [
        "Prompt style",
        "Project context in descriptive prompt",
        "Tool profile",
        "Context access",
        "Transcript scope",
        "Skill exposure",
        "Memory exposure",
        "Telemetry",
        "Meter style",
        "Edit timing",
        "Cues",
        "Reminders",
        "TTSR",
        "Intent tracing",
        "Bash output",
        "Auto-prune",
        "Compaction",
        "Effort grant",
        "Context editing",
        "Status indicator",
      ]);
      const choices: Record<
        string,
        { prefix: string; values: string[]; doc?: DocumentedSetting; docValue?: Record<string, string> }
      > = {
        "Prompt style": {
          prefix: "prompt",
          values: ["normal", "minimal", "freehand", "raw", "descriptive"],
          doc: "promptMode",
        },
        "Project context in descriptive prompt": {
          prefix: "prompt context",
          values: ["on", "off"],
          doc: "promptProjectContext",
          docValue: { on: "true", off: "false" },
        },
        "Tool profile": { prefix: "tools", values: ["native", "hybrid", "bash"], doc: "toolProfile" },
        "Context access": { prefix: "access", values: ["tool", "file", "both"], doc: "contextAccess" },
        "Transcript scope": { prefix: "transcript", values: ["safe", "full"], doc: "transcriptScope" },
        "Skill exposure": { prefix: "skills", values: ["catalog", "full", "off"], doc: "skillMode" },
        "Memory exposure": { prefix: "memory", values: ["native", "lean"], doc: "memoryMode" },
        Telemetry: { prefix: "telemetry", values: ["manual", "auto", "adaptive", "ui", "meter"], doc: "telemetry" },
        "Meter style": { prefix: "meterStyle", values: ["freehand", "percent"], doc: "meterStyle" },
        "Edit timing": { prefix: "editTiming", values: ["immediate", "cache-aware"], doc: "editTiming" },
        Cues: { prefix: "cues", values: ["on", "off"], doc: "cues" },
        Reminders: { prefix: "reminders", values: ["native", "off"], doc: "reminders" },
        TTSR: { prefix: "ttsr", values: ["native", "off"], doc: "ttsr" },
        "Intent tracing": { prefix: "intentTracing", values: ["native", "off"], doc: "intentTracing" },
        "Bash output": { prefix: "bashOutput", values: ["native", "raw"], doc: "bashOutput" },
        "Auto-prune": { prefix: "autoPrune", values: ["native", "off"], doc: "autoPrune" },
        Compaction: { prefix: "compaction", values: ["native", "last-resort", "freehand"], doc: "compaction" },
        "Effort grant": { prefix: "effort", values: ["off", ...effortChoices(ctx)] },
        "Context editing": {
          prefix: "edits",
          values: ["pause", "resume"],
          doc: "contextEditing",
          docValue: { pause: "paused", resume: "enabled" },
        },
        "Status indicator": {
          prefix: "statusbar",
          values: ["on", "off"],
          doc: "statusIndicator",
          docValue: { on: "true", off: "false" },
        },
      };
      const row = category ? choices[category] : undefined;
      if (!row) return;
      // "value — what it does", from the same text as /freehand settings.
      const docChoices: Record<string, { description: string }> | undefined = row.doc
        ? (SETTING_DOCS as Record<string, SettingDoc>)[row.doc]?.choices
        : undefined;
      const labels = row.values.map((value) => {
        const choice = docChoices?.[row.docValue?.[value] ?? value];
        return { value, label: choice ? `${value} — ${choice.description}` : value };
      });
      const picked = await choose(
        ctx,
        row.doc
          ? `${category ?? ""} — ${(SETTING_DOCS as Record<string, SettingDoc>)[row.doc]?.help ?? ""}`
          : (category ?? ""),
        labels.map((item) => item.label),
      );
      const value = labels.find((item) => item.label === picked)?.value;
      if (!value) return;
      if (
        category === "Effort grant" &&
        value !== "off" &&
        !(await confirmUI(
          ctx,
          "Grant reasoning control",
          `Allow this exact model (${modelKey(ctx) ?? "unknown"}) to change session effort up to ${value}? This is not a spending limit.`,
        ))
      )
        return;
      if (
        category === "Tool profile" &&
        !(await confirmUI(
          ctx,
          "Change tool profile",
          `Apply ${value} to the current native selection? OMP permissions still apply.`,
        ))
      )
        return;
      return handleCommand(`${row.prefix} ${value}`, ctx);
    }
    return UNHANDLED;
  };
  const handleExploreFamily = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "statusbar on" || cmd === "statusbar off") {
      s.uiPrefs = { ...(s.uiPrefs ?? effectiveUi({})), statusIndicator: cmd.endsWith("on") };
      return notifyUI(ctx, `Freehand status indicator ${cmd.endsWith("on") ? "on" : "off"} (session only).`, "info");
    }
    if (cmd.startsWith("telemetry interval ")) {
      const n = Number(cmd.slice("telemetry interval ".length));
      if (!Number.isInteger(n) || n < 1 || n > 128) return notifyUI(ctx, "Choose an integer 1–128.", "warning");
      s.uiPrefs = { ...(s.uiPrefs ?? effectiveUi({})), telemetryInterval: n };
      s.lastFooter = undefined;
      s.lastUiPulse = undefined;
      return notifyUI(ctx, `Telemetry interval ${n} observed turns (session only).`, "info");
    }
    if (cmd === "explore") {
      if (!uiAvailable(ctx) || typeof ctx.ui.select !== "function")
        return notifyUI(
          ctx,
          "Interactive UI unavailable. Use freehand_context history/groups/recall or native history://.",
          "info",
        );
      const mode = await choose(ctx, "Context explorer", [
        "Group by turn",
        "Group by batch",
        "Search recorded text",
        "Restore saved overlay",
      ]);
      if (!mode) return;
      let branch = ctx.sessionManager.getBranch();
      const edits = readEdits(branch);
      if (mode === "Search recorded text") {
        if (typeof ctx.ui.input !== "function") return notifyUI(ctx, "Native text input unavailable.", "warning");
        const q = await ctx.ui.input("Literal search query (current branch)");
        if (!q) return;
        let offset = 0;
        for (let pages = 0; pages < 100; pages++) {
          const result = historySearch(ctx.sessionManager.getBranch(), q, offset);
          const rows = result.results ?? [];
          if (!rows.length) return notifyUI(ctx, `No further matches. ${result.coverage ?? result.status}.`, "info");
          const labels = rows.map(
            (x, i: number) => `${i + 1}. ${safeText(x.role, 30)} · ${safeText(x.excerpt, 100).replace(/\n/g, " ")}`,
          );
          if (result.nextOffset !== null) labels.push("Next page");
          const picked = await choose(ctx, `History search (${result.coverage})`, labels);
          if (!picked) return;
          if (picked === "Next page") {
            offset = result.nextOffset ?? offset;
            continue;
          }
          return notifyUI(ctx, safeText(rows[labels.indexOf(picked)].excerpt, 400), "info");
        }
        return;
      }
      if (mode === "Restore saved overlay") {
        const ids = [...edits.keys()].filter((x) => !ASSISTANT_ID.test(x));
        if (!ids.length) return notifyUI(ctx, "No saved tool-result overlays.", "info");
        let off = 0,
          selected: string | undefined;
        for (let p = 0; p < 100; p++) {
          const page = ids.slice(off, off + 25),
            labels = page.map((id, i) => `${i + 1}. ${safeText(id, 160)}`);
          if (off + 25 < ids.length) labels.push("Next page");
          const picked = await choose(ctx, "Restore exact saved result ID", labels);
          if (!picked) return;
          if (picked === "Next page") {
            off += 25;
            continue;
          }
          selected = page[labels.indexOf(picked)];
          break;
        }
        if (
          !selected ||
          !(await confirmUI(
            ctx,
            "Restore overlay",
            `Restore original active result for ${safeText(selected, 160)}? Does not reinsert compacted history.`,
          ))
        )
          return;
        if (s.transcriptBusy || !readEdits(ctx.sessionManager.getBranch()).has(selected))
          return notifyUI(ctx, "Overlay no longer available or edit operation busy.", "warning");
        s.transcriptBusy = true;
        try {
          discardTranscript(s);
          await pi.appendEntry(BATCH_ENTRY, { edits: [{ id: selected, replacement: null }] });
          s.editedIds?.delete(selected);
          return notifyUI(ctx, "Saved overlay cleared; original journal unchanged.", "info");
        } finally {
          s.transcriptBusy = false;
        }
      }
      const groupMode = mode === "Group by turn" ? "turn" : "batch";
      let offset = 0;
      for (let pages = 0; pages < 100; pages++) {
        branch = ctx.sessionManager.getBranch();
        const listing = contextGroups(s, branch, readEdits(branch), groupMode, undefined, offset);
        const rows = "groups" in listing ? listing.groups : [];
        if (!rows.length)
          return notifyUI(
            ctx,
            `No active groups (${listing.status}); run a normal request first or resume edits.`,
            "info",
          );
        const labels = rows.map(
          (g, i: number) => `${i + 1}. ${safeText(g.id, 100)} · ${g.eligibleResults} results · ${g.visibleChars} chars`,
        );
        if ("nextOffset" in listing && listing.nextOffset !== null) labels.push("Next page");
        const picked = await choose(ctx, `Context groups · ${groupMode}`, labels);
        if (!picked) return;
        if (picked === "Next page") {
          offset = ("nextOffset" in listing ? listing.nextOffset : null) ?? offset;
          continue;
        }
        const gid = rows[labels.indexOf(picked)].id;
        let rowOffset = 0;
        for (let inner = 0; inner < 100; inner++) {
          const currentBranch = ctx.sessionManager.getBranch(),
            detail = contextGroups(s, currentBranch, readEdits(currentBranch), groupMode, gid, rowOffset),
            rs = "results" in detail ? detail.results : [];
          if (!rs.length) return notifyUI(ctx, "Group unavailable or no further rows.", "info");
          const names = rs.map(
            (x, i: number) =>
              `${i + 1}. ${safeText(x.tool, 40)} · ${x.visibleChars}/${x.chars} chars · ${safeText(x.id, 100)}`,
          );
          if ("nextOffset" in detail && detail.nextOffset !== null) names.push("Next page");
          const row = await choose(ctx, `Group ${safeText(gid, 100)}`, names);
          if (!row) return;
          if (row === "Next page") {
            rowOffset = ("nextOffset" in detail ? detail.nextOffset : null) ?? rowOffset;
            continue;
          }
          const target = rs[names.indexOf(row)],
            originals = ctx.sessionManager
              .getBranch()
              .filter(
                (e): e is { type: string; message: Result } =>
                  !!e &&
                  typeof e === "object" &&
                  "type" in e &&
                  e.type === "message" &&
                  "message" in e &&
                  isResult(e.message) &&
                  e.message.toolCallId === target.id,
              );
          if (originals.length !== 1) return notifyUI(ctx, "Original no longer uniquely identifiable.", "warning");
          return notifyUI(
            ctx,
            `Recorded original (preview; ${target.chars} chars):\n${safeText(textOf(originals[0].message), 1800)}`,
            "info",
          );
        }
        return;
      }
      return;
    }

    return UNHANDLED;
  };
  const handleEditsAssistant = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "edits" || cmd === "edits status")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            mode: s.editsPaused ? "paused" : "active",
            saved: readEdits(ctx.sessionManager.getBranch()).size,
            note: "Pause bypasses only Freehand context edits in this loaded session. No journal deletion, retry, or compaction. Restart resumes the overlay.",
          },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "edits pause" || cmd === "edits resume") {
      if (s.transcriptBusy)
        return notifyUI(ctx, "A context edit operation is in progress; try again when idle.", "warning");
      try {
        discardTranscript(s);
      } catch {
        return notifyUI(
          ctx,
          "Temporary transcript cleanup failed; discard it before switching overlay mode.",
          "warning",
        );
      }
      s.editsPaused = cmd.endsWith("pause");
      if (s.editsPaused) resetFreehandReminderState(R.reminderState(s), "context", Date.now());
      if (s.editsPaused) {
        s.editedIds = undefined;
        s.cleanupOpportunityOpen = false;
      }
      return notifyUI(
        ctx,
        `Freehand context overlay ${s.editsPaused ? "paused; original active messages will be used on subsequent requests" : "resumed; saved edits apply on subsequent requests"}. No provider retry or history change triggered.`,
        "info",
      );
    }
    if (cmd === "assistant" || cmd === "assistant status")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            enabled: assistantAllowed(s, ctx),
            model: modelKey(ctx),
            api: ctx.model?.api ?? null,
            replay: s.assistantReplay ?? null,
            recovery: s.assistantRecovery ?? null,
            saved: [...readEdits(ctx.sessionManager.getBranch()).keys()].filter((id) => ASSISTANT_ID.test(id)).length,
            note: "Experimental, session/model scoped; not saved to profile. On re-enables saved eligible assistant overlays. Off bypasses them without deleting them. Normal reset/restore clears them.",
          },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "assistant on" || cmd === "assistant off") {
      if (s.transcriptBusy) return notifyUI(ctx, "A context operation is in progress.", "warning");
      if (cmd.endsWith("off")) {
        s.assistantGrant = undefined;
        s.assistantRows = undefined;
        s.assistantDiagnostics = undefined;
        s.assistantApplied = 0;
        s.assistantReplay = undefined;
        return notifyUI(
          ctx,
          "Assistant overlays disabled; saved entries retained, originals used for subsequent requests.",
          "info",
        );
      }
      if (s.profile === "off" || !assistantIdentity(ctx))
        return notifyUI(
          ctx,
          "Assistant editing requires active Freehand and a known model/API identity. No change made.",
          "warning",
        );
      s.assistantGrant = assistantIdentity(ctx)!;
      s.assistantRows = undefined;
      s.assistantDiagnostics = undefined;
      s.assistantRecovery = undefined;
      s.assistantReplay = undefined;
      s.assistantApplied = 0;
      return notifyUI(
        ctx,
        "Experimental assistant editing enabled for this loaded model/session; existing eligible saved overlays may reapply. Use assistant_inspect after the next request. Not saved to profile.",
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleInterventionsCompaction = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "interventions" || cmd === "interventions status") {
      let settings: Record<string, unknown> | null = null;
      let registryStatus = "unavailable";
      try {
        // OMP's registry lookup, passed in by the plugin entry; read this
        // session's own settings scope (including session-only overrides).
        const lookup = options.host?.lookup;
        const scope = options.host?.findScopedSettings?.(ctx.cwd);
        if (scope && typeof lookup === "function") {
          settings = readInterventionSettings(scope, lookup);
          registryStatus = "read-only";
        }
      } catch {
        /* no fallback reads or settings writes */
      }
      const counts = s.interventionCounts ?? {};
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            model: modelKey(ctx),
            profile: s.profile,
            registryStatus,
            settings,
            observedEvents: {
              ttsrTriggered: counts.ttsr_triggered ?? 0,
              todoReminder: counts.todo_reminder ?? 0,
              autoCompactionStart: counts.auto_compaction_start ?? 0,
              autoRetryStart: counts.auto_retry_start ?? 0,
            },
            scope:
              "Observed main-session event emissions while Freehand is active, since load or last session/branch transition; across model changes. Not historical counts, actual warning counts, or a cost ledger.",
            nativeControls: {
              advisor: "/advisor status; /advisor on; /advisor off",
              subagentAdvisor: "/agents (per-agent advisor)",
              other: "/settings",
            },
            note: "Read-only effective settings, not proof of runtime activity. Advisor roster and per-rule overrides may differ; mid-run nudges and hidden capture calls are not fully covered by events. Ratchet is a callable feature, not automatic intervention. Parent overrides may be inherited by children; Freehand writes only the session-only overrides listed in /freehand doctor nativeOverrides and does not suppress events.",
          },
          null,
          2,
        ),
        "info",
      );
    }
    if (cmd === "compaction" || cmd === "compaction status")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            freehand: {
              mode: s.compactionMode ?? "native",
              reserve: s.compactionReserve ?? 95,
              last: s.nativeStatus?.compaction ?? null,
              note: "last-resort applies session-only compaction.thresholdPercent=reserve; freehand applies a fixed compaction.thresholdTokens=contextWindow-16384. Both disable idle compaction and pin providers.cacheWarmingStrategy=keepalive. Manual /compact and overflow recovery stay native; compaction.enabled is untouched.",
            },
            nativeOverrides: s.nativeStatus ?? null,
            nativeContext: R.nativeContextStatus(s, ctx),
          },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "compaction native" || cmd === "compaction last-resort" || cmd === "compaction freehand") {
      s.compactionMode = cmd.endsWith("native") ? "native" : cmd.endsWith("freehand") ? "freehand" : "last-resort";
      await R.syncNative(s, ctx);
      const last = s.nativeStatus?.compaction;
      const detail =
        s.compactionMode === "last-resort"
          ? ` (native threshold ${s.compactionReserve ?? 95}%, idle compaction off)`
          : s.compactionMode === "freehand"
            ? last?.fallback
              ? ` (context window unknown; last-resort reserve ${s.compactionReserve ?? 95}% used)`
              : ` (fixed threshold ${last?.thresholdTokens ?? "unknown"} tokens, idle compaction off)`
            : "";
      return notifyUI(ctx, `Freehand compaction: ${s.compactionMode}${detail}. Session only.`, "info");
    }
    if (cmd.startsWith("compaction reserve ")) {
      const n = Number(cmd.slice("compaction reserve ".length));
      if (!Number.isInteger(n) || n < 50 || n > 99) return notifyUI(ctx, "Choose an integer 50–99.", "warning");
      s.compactionReserve = n;
      await R.syncNative(s, ctx);
      return notifyUI(ctx, `Freehand compaction reserve: ${n}%. Session only.`, "info");
    }
    return UNHANDLED;
  };
  const handleProfileFamily = async (cc: CmdCtx) => {
    const { s, ctx, cmd, profileLocation } = cc;
    if (cmd === "discovery" || cmd === "discovery status")
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            requestedLoadMode: R.registeredLoadMode,
            selected: pi.getActiveTools().includes(TOOL),
            nativeMode: "not-inspected",
            note: "Startup setting or OMP_FREEHAND_DISCOVERABLE=1/0. Native OMP determines presentation and approval; selection does not prove direct schema exposure. Restart required.",
          },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "pulse") return notifyUI(ctx, await footer(ctx, s), "info");
    if (cmd === "resources") return notifyUI(ctx, JSON.stringify(resourceLedger(ctx), null, 2), "info");
    if (cmd === "resources tree") return notifyUI(ctx, JSON.stringify(treeResources(ctx), null, 2), "info");
    if (cmd === "profile" || cmd === "profile status") {
      try {
        return notifyUI(
          ctx,
          JSON.stringify(
            {
              path: profileLocation.path,
              saved: readProfile(profileLocation.path),
              nativeSettings: s.nativeSettings,
              note: "Legacy exact-model profiles apply at startup and at the next normal user prompt after a model change; unmatched models are off unless an explicit model rule or session preset selects Freehand. Up to 16 exact bindings. Global save replaces all bindings. Live changes are not saved automatically. Mid-loop retries are not profile boundaries.",
            },
            null,
            2,
          ),
          "info",
        );
      } catch (e) {
        return notifyUI(ctx, `Profile unavailable: ${String(e)}`, "warning");
      }
    }
    if (cmd === "profile save" || cmd === "profile save model") {
      try {
        const onlyModel = cmd === "profile save model" ? modelKey(ctx) : null;
        if (cmd === "profile save model" && !onlyModel)
          return notifyUI(ctx, "Current model identity unavailable; profile not saved.", "warning");
        R.effortStatus(s, ctx); // Clear a stale model-specific grant before saving.
        const snapshot = R.sessionSnapshot(s, onlyModel);
        if (onlyModel) {
          const previous = readProfile(profileLocation.path);
          const others = previous?.onlyModel ? R.scopedRows(previous).filter((row) => row.onlyModel !== onlyModel) : [];
          if (others.length >= 16)
            throw new Error(
              "Maximum 16 model bindings; use profile save to replace with a global profile or profile forget to clear.",
            );
          if (others.length) snapshot.modelProfiles = others;
        }
        saveProfile(snapshot, profileLocation.path);
        s.savedScope = onlyModel ? snapshot : undefined;
        s.lastModel = modelKey(ctx);
        return notifyUI(
          ctx,
          `Freehand preferences saved: ${profileLocation.path}. Native settings may override non-authorization fields on restart. UI-only mode/interval are native settings, not legacy profile fields. ${onlyModel ? `Exact model binding: ${onlyModel}; unmatched models off unless a model rule or session preset opts them in.` : "Global profile; previous model bindings replaced."} Any effort permission is exact-model only.`,
          "info",
        );
      } catch (e) {
        return notifyUI(ctx, `Profile save failed: ${String(e)}`, "warning");
      }
    }
    if (cmd === "profile apply") {
      try {
        const saved = readProfile(profileLocation.path);
        if (!saved) return notifyUI(ctx, "No saved Freehand profile.", "warning");
        await R.restoreProfile(s, ctx, saved);
        s.savedScope = saved.onlyModel ? saved : undefined;
        return notifyUI(ctx, `Freehand saved profile applied: ${s.profile}; prompt=${s.promptMode}.`, "info");
      } catch (e) {
        return notifyUI(ctx, `Profile apply failed: ${String(e)}`, "warning");
      }
    }
    if (cmd === "profile forget") {
      try {
        if (!profileLocation.path) throw new Error("Scoped profile path unavailable");
        unlinkSync(profileLocation.path);
      } catch (e) {
        const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
        if (code !== "ENOENT") return notifyUI(ctx, `Profile removal failed: ${String(e)}`, "warning");
      }
      s.savedScope = undefined;
      return notifyUI(
        ctx,
        "Saved Freehand profile cleared. Current session unchanged; future starts use native settings or context-only defaults.",
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleDynamicTools = async (cc: CmdCtx) => {
    const { s, ctx, cmd, rawArgs } = cc;
    if (cmd === "dynamic" || cmd === "dynamic status")
      return notifyUI(ctx, JSON.stringify(R.dynamicStatus(s, ctx), null, 2), "info");
    if (cmd === "dynamic off") {
      try {
        await R.revokeDynamic(s);
        return notifyUI(ctx, "Dynamic tool grant revoked; session additions removed from native selection.", "info");
      } catch (e) {
        return notifyUI(ctx, `Dynamic revoke incomplete: ${String(e)}`, "warning");
      }
    }
    if (cmd.startsWith("dynamic allow ")) {
      try {
        const key = modelKey(ctx);
        if (!key || !isRestricted(s.profile)) throw new Error("Use hybrid, bash or custom first");
        const names = validateCustomTools(
          rawArgs
            .slice("dynamic allow ".length)
            .split(",")
            .map((t) => t.trim()),
        );
        const registered = R.registeredNames(),
          current = pi.getActiveTools();
        if (!current.includes(TOOL)) throw new Error("Freehand not active in native selection");
        const missing = names.filter((t) => !s.original.includes(t) || !registered.has(t));
        if (missing.length)
          throw new Error(`Not in original native selection and live registry: ${missing.join(", ")}`);
        // Replacing a grant is explicit and removes only our earlier additions.
        await R.revokeDynamic(s);
        s.dynamicGrant = { model: key, names, added: new Set() };
        return notifyUI(ctx, JSON.stringify(R.dynamicStatus(s, ctx), null, 2), "info");
      } catch (e) {
        return notifyUI(ctx, `Dynamic grant unchanged or revoke incomplete: ${String(e)}`, "warning");
      }
    }
    if (cmd === "tools") return notifyUI(ctx, JSON.stringify(R.toolStatus(s), null, 2), "info");
    if (cmd === "tools custom" || cmd.startsWith("tools custom ")) {
      try {
        const selected =
          cmd === "tools custom"
            ? undefined
            : validateCustomTools(
                rawArgs
                  .slice("tools custom ".length)
                  .split(",")
                  .map((t) => t.trim()),
              );
        await R.apply(s, "custom", selected);
        return notifyUI(ctx, JSON.stringify(R.toolStatus(s), null, 2), "info");
      } catch (e) {
        return notifyUI(ctx, `Cannot change custom toolset: ${String(e)}`, "warning");
      }
    }
    const selection: Profile | undefined =
      cmd === "tools native"
        ? "context"
        : cmd === "tools hybrid"
          ? "hybrid"
          : cmd === "tools bash"
            ? "bash"
            : cmd === "off" || cmd === "context" || cmd === "hybrid" || cmd === "bash"
              ? cmd
              : undefined;
    if (selection) {
      if (selection === "off") {
        try {
          discardTranscript(s);
        } catch (e) {
          return notifyUI(ctx, `Cannot clean transcript: ${String(e)}`, "warning");
        }
      }
      const previousProfile = s.profile;
      await R.syncNative(s, ctx, selection);
      try {
        await R.apply(s, selection);
      } catch (e) {
        await R.syncNative(s, ctx, previousProfile);
        return notifyUI(ctx, `Cannot change Freehand toolset: ${String(e)}`, "warning");
      }
      if (selection === "off") s.effortGrant = undefined;
      return notifyUI(
        ctx,
        `Freehand: ${selection}. Applies to following requests. /freehand tools for active tool names.`,
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleMemoryEffort = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "memory") return notifyUI(ctx, JSON.stringify(R.memoryStatus(s), null, 2), "info");
    if (cmd === "memory native" || cmd === "memory lean") {
      const previous = s.memoryMode;
      s.memoryMode = cmd.endsWith("native") ? "native" : "lean";
      try {
        if (s.profile !== "off") await R.apply(s, s.profile);
      } catch (e) {
        s.memoryMode = previous;
        return notifyUI(ctx, `Cannot change memory tool selection: ${String(e)}`, "warning");
      }
      return notifyUI(ctx, JSON.stringify(R.memoryStatus(s), null, 2), "info");
    }
    if (cmd === "effort" || cmd.startsWith("effort ")) {
      if (cmd === "effort") return notifyUI(ctx, JSON.stringify(R.effortStatus(s, ctx), null, 2), "info");
      const value = cmd.slice(7).trim();
      if (value === "off") {
        s.effortGrant = undefined;
        return notifyUI(
          ctx,
          "Freehand effort control off. Current session level unchanged; use OMP's native effort selector to change it.",
          "info",
        );
      }
      if (s.profile === "off" || !isEffort(value))
        return notifyUI(
          ctx,
          "Enable Freehand first; choose a concrete ceiling: minimal, low, medium, high, xhigh, max.",
          "warning",
        );
      const key = modelKey(ctx),
        current = pi.getThinkingLevel();
      if (!key || !effortCeilingEligible(ctx, value, current))
        return notifyUI(
          ctx,
          "No eligible concrete model effort metadata for that ceiling. Leave OMP in control.",
          "warning",
        );
      s.effortGrant = { modelKey: key, ceiling: value };
      return notifyUI(
        ctx,
        `Freehand effort enabled for ${key}; ceiling=${value}; current unchanged (${current}). This grants session-level changes, not a spending limit. /freehand effort off revokes access.`,
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleTelemetryCuesAccess = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "telemetry meter") {
      s.meter = true;
      s.autoTelemetry = false;
      s.uiPrefs = {
        ...(s.uiPrefs ?? effectiveUi({})),
        uiTelemetry: false,
        adaptiveTelemetry: false,
        ...(typeof s.nativeSettings?.preferences?.telemetryInterval !== "number" ? { telemetryInterval: 1 } : {}),
      };
      rt(s).meterCache = undefined;
      rt(s).lastMeterTurnIndex = undefined;
      s.lastFooter = undefined;
      s.lastAlertKey = undefined;
      resetUI(ctx, s, isMainAgent(ctx));
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand telemetry: meter (one neutral line every ${s.uiPrefs.telemetryInterval} turn(s), delivered as passive context after the turn's tool results; no advice).`,
        "info",
      );
    }
    if (
      cmd === "telemetry auto" ||
      cmd === "telemetry manual" ||
      cmd === "telemetry ui" ||
      cmd === "telemetry adaptive"
    ) {
      const adaptive = cmd === "telemetry adaptive";
      s.meter = false;
      rt(s).meterCache = undefined;
      rt(s).lastMeterTurnIndex = undefined;
      s.autoTelemetry = cmd === "telemetry auto";
      s.uiPrefs = {
        ...(s.uiPrefs ?? effectiveUi({})),
        uiTelemetry: cmd === "telemetry ui",
        adaptiveTelemetry: adaptive,
      };
      s.lastFooter = undefined;
      s.lastAlertKey = undefined;
      resetUI(ctx, s, isMainAgent(ctx));
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand telemetry: ${adaptive ? "adaptive (model-visible only on flagged pressure or cold cache)" : s.uiPrefs.uiTelemetry ? "UI-only (no model tokens)" : s.autoTelemetry ? "auto (passive tool-result context)" : "manual (meter)"}.`,
        "info",
      );
    }
    if (cmd === "cues on" || cmd === "cues off") {
      s.cues = cmd === "cues on" ? "on" : "off";
      s.lastFooter = undefined;
      s.lastAlertKey = undefined;
      return notifyUI(
        ctx,
        `Freehand cues: ${s.cues}. ${s.cues === "off" ? "No policy line and no advice in pulses; prompt and meter stay descriptive." : "Policy line and pulse advice enabled."} Applies to following requests.`,
        "info",
      );
    }
    if (cmd === "access tool" || cmd === "access file" || cmd === "access both") {
      const previous = s.contextAccess;
      s.contextAccess = cmd.slice(7) as "tool" | "file" | "both";
      await R.syncNative(s, ctx);
      try {
        await R.apply(s, s.profile);
      } catch (e) {
        s.contextAccess = previous;
        await R.syncNative(s, ctx);
        return notifyUI(ctx, `Context access unchanged: ${String(e)}`, "warning");
      }
      return notifyUI(
        ctx,
        `Freehand context access: ${s.contextAccess}. ${s.contextAccess === "tool" ? "freehand_context tool only." : `Transcript file ${rt(s).path ?? "is written after the next turn"}${s.contextAccess === "file" ? "; freehand_context hidden" : "; freehand_context also available"}.`} Prompt changes apply at the next user prompt.`,
        "info",
      );
    }
    return UNHANDLED;
  };
  const handleTranscriptSkills = async (cc: CmdCtx) => {
    const { s, ctx, cmd, rawArgs } = cc;
    if (cmd === "transcript edit") return R.transcriptEditCommand(s, ctx);
    if (cmd === "transcript range" || cmd.startsWith("transcript range "))
      return R.transcriptRangeCommand(s, ctx, rawArgs.slice("transcript range".length).trim());
    if (cmd === "transcript rollback") return R.transcriptRollbackCommand(s, ctx);

    if (cmd === "transcript" || cmd === "transcript status") {
      const fr = rt(s);
      return notifyUI(
        ctx,
        JSON.stringify(
          {
            access: s.contextAccess ?? "tool",
            scope: s.transcriptScope ?? "safe",
            path: fr.path ?? null,
            location: fr.pathKind ?? null,
            address: fr.localUrl ?? fr.path ?? null,
            written: !!fr.lastDoc,
            entries: fr.lastDoc?.entries.length ?? 0,
            lastStatus: fr.status ?? null,
            paused: !!s.editsPaused,
            note: "Accepted edits are journaled and reversible (/freehand reset clears tool-result edits). Invalid edits are rejected whole and reported in the meter line.",
          },
          null,
          2,
        ),
        "info",
      );
    }
    if (cmd === "transcript safe" || cmd === "transcript full") {
      s.transcriptScope = cmd.endsWith("full") ? "full" : "safe";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand transcript scope: ${s.transcriptScope}. The file is rewritten after the next turn.`,
        "info",
      );
    }
    if (cmd === "skills full" || cmd === "skills catalog" || cmd === "skills off") {
      s.skillMode = cmd.endsWith("catalog") ? "catalog" : cmd.endsWith("off") ? "off" : "full";
      s.catalog = [];
      s.promptReport = undefined;
      await R.syncNative(s, ctx);
      const nativeNote =
        s.skillMode === "off"
          ? " Native prompt skill listing is disabled for this session (skill:// stays available); it takes effect at the next base-prompt rebuild, and the descriptive prompt omits skills immediately."
          : " Native prompt skill listing is left to OMP; a stale base prompt updates at the next rebuild.";
      return notifyUI(ctx, `Freehand skills: ${s.skillMode}. Applies at next user prompt.${nativeNote}`, "info");
    }
    return UNHANDLED;
  };
  const handleModeSetters = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "reminders" || cmd === "reminders status")
      return notifyUI(
        ctx,
        `Freehand reminders: ${s.reminders ?? "native"}. native leaves OMP todo reminders and mid-run nudges on; off disables both for this session via native overrides.`,
        "info",
      );
    if (cmd === "reminders native" || cmd === "reminders off") {
      s.reminders = cmd.endsWith("off") ? "off" : "native";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand reminders: ${s.reminders}. ${s.reminders === "off" ? "Native todo reminders and mid-run nudges disabled for this session." : "Native todo reminders left on."}`,
        "info",
      );
    }
    if (cmd === "ttsr" || cmd === "ttsr status")
      return notifyUI(
        ctx,
        `Freehand TTSR: ${s.ttsr ?? "native"}. native leaves OMP stream rules on; off sets ttsr.enabled=false for this session.`,
        "info",
      );
    if (cmd === "ttsr native" || cmd === "ttsr off") {
      s.ttsr = cmd.endsWith("off") ? "off" : "native";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand TTSR: ${s.ttsr}. ${s.ttsr === "off" ? "Native stream rules disabled for this session." : "Native stream rules left on."}`,
        "info",
      );
    }
    if (cmd === "intenttracing" || cmd === "intenttracing status")
      return notifyUI(
        ctx,
        `Freehand intent tracing: ${s.intentTracing ?? "native"}. native keeps OMP's per-call intent prompt; off sets tools.intentTracing=false for this session.`,
        "info",
      );
    if (cmd === "intenttracing native" || cmd === "intenttracing off") {
      s.intentTracing = cmd.endsWith("off") ? "off" : "native";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand intent tracing: ${s.intentTracing}. ${s.intentTracing === "off" ? "Native intent-tracing prompts disabled for this session." : "Native intent-tracing prompts left on."}`,
        "info",
      );
    }
    if (cmd === "bashoutput" || cmd === "bashoutput status")
      return notifyUI(
        ctx,
        `Freehand bash output: ${s.bashOutput ?? "native"}. native keeps the shell minimizer and column cap; raw disables both for this session.`,
        "info",
      );
    if (cmd === "bashoutput native" || cmd === "bashoutput raw") {
      s.bashOutput = cmd.endsWith("raw") ? "raw" : "native";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand bash output: ${s.bashOutput}. ${s.bashOutput === "raw" ? "Shell minimizer and per-line column cap disabled for this session." : "Native shell output handling left on."}`,
        "info",
      );
    }
    if (cmd === "autoprune" || cmd === "autoprune status")
      return notifyUI(
        ctx,
        `Freehand auto-prune: ${s.autoPrune ?? "native"}. native keeps OMP's cache-aware stale-read and useless-result pruning; off disables both for this session (only the model prunes).`,
        "info",
      );
    if (cmd === "autoprune native" || cmd === "autoprune off") {
      s.autoPrune = cmd.endsWith("off") ? "off" : "native";
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand auto-prune: ${s.autoPrune}. ${s.autoPrune === "off" ? "OMP read-supersede and useless-result pruning disabled for this session." : "Native cache-aware pruning left on."}`,
        "info",
      );
    }
    if (cmd === "meterstyle" || cmd === "meterstyle status")
      return notifyUI(
        ctx,
        `Freehand meter style: ${s.meterStyle ?? "percent"}. freehand selects the FreeHand-style meter; percent keeps the compact percent format.`,
        "info",
      );
    if (cmd === "meterstyle freehand" || cmd === "meterstyle percent") {
      s.meterStyle = cmd.endsWith("freehand") ? "freehand" : "percent";
      return notifyUI(ctx, `Freehand meter style: ${s.meterStyle}. Applies to subsequent meter lines.`, "info");
    }
    if (cmd === "edittiming" || cmd === "edittiming status")
      return notifyUI(
        ctx,
        `Freehand edit timing: ${s.editTiming ?? "immediate"}. immediate applies saved edits before the next request; cache-aware defers them to a cache-safe boundary.`,
        "info",
      );
    if (cmd === "edittiming immediate" || cmd === "edittiming cache-aware") {
      s.editTiming = cmd.endsWith("cache-aware") ? "cache-aware" : "immediate";
      return notifyUI(ctx, `Freehand edit timing: ${s.editTiming}. Applies to subsequent requests.`, "info");
    }
    return UNHANDLED;
  };
  const handlePromptReset = async (cc: CmdCtx) => {
    const { s, ctx, cmd } = cc;
    if (cmd === "prompt")
      return notifyUI(
        ctx,
        JSON.stringify(
          rt(s).descriptive ??
            s.promptReport ?? { mode: s.skillMode, promptMode: s.promptMode, status: "not-prepared-yet" },
          null,
          2,
        ),
        "info",
      );
    if (cmd === "prompt context on" || cmd === "prompt context off") {
      s.promptProjectContext = cmd.endsWith("on");
      return notifyUI(
        ctx,
        `Descriptive prompt project/user context: ${s.promptProjectContext ? "kept" : "omitted"}. Applies at next user prompt.`,
        "info",
      );
    }
    if (
      cmd === "prompt raw" ||
      cmd === "prompt freehand" ||
      cmd === "prompt minimal" ||
      cmd === "prompt normal" ||
      cmd === "prompt descriptive"
    ) {
      s.promptMode = cmd.slice(7) as PromptMode;
      s.promptReport = undefined;
      await R.syncNative(s, ctx);
      return notifyUI(
        ctx,
        `Freehand prompt: ${s.promptMode}. Applies at next user prompt; project and runtime metadata retained. Freehand and raw relax recognized stock tactics only. An explicitly launched native-minimal template takes precedence; restart without that template to return to stock.`,
        "info",
      );
    }

    if (cmd === "reset") {
      const edits = readEdits(ctx.sessionManager.getBranch());
      if (s.transcriptBusy) return notifyUI(ctx, "A context edit operation is in progress.", "warning");
      if (s.transcript) discardTranscript(s);
      if (edits.size)
        await pi.appendEntry(BATCH_ENTRY, {
          edits: [...edits.keys()].map((id) => ({ id, replacement: null }) satisfies Edit),
        });
      s.editedIds = undefined;
      return notifyUI(ctx, `Cleared ${edits.size} branch edits.`, "info");
    }
    notifyUI(
      ctx,
      "Usage: /freehand (settings) · /freehand menu | agents [main|all|names] | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | telemetry adaptive | skills full | skills catalog | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt | meter details | transcript edit | transcript range [<firstGroup> <lastGroup>] | transcript rollback | completion | completion set <JSON argv> | completion off | image attach [path] | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | compaction | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset | settings | presets | guide | explain",
      "warning",
    );
  };
  async function handleCommand(args: string, ctx: HookCtx): Promise<unknown> {
    const rawArgs = args.trim();
    const cmd = rawArgs.toLowerCase();
    const s = get(ctx);
    if (!s) return handleStockCommand(rawArgs, cmd, ctx);
    if (cmd === "agents" || cmd.startsWith("agents ") || cmd === "models" || cmd.startsWith("models "))
      return handleRulesCommand(rawArgs, ctx, s);
    if (cmd === "meter details") return R.meterDetailsCommand(s, ctx);
    if (cmd === "completion" || cmd.startsWith("completion ")) return R.completionCommand(ctx, rawArgs);
    if (cmd === "image attach" || cmd.startsWith("image attach ")) return R.imageAttachCommand(ctx, rawArgs);
    const profileLocation = s.profileLocation ?? { path: null, source: "not-initialized" };
    const activeTarget: PresetTarget = {
      preset: s.preset ?? "inherit",
      source: s.presetSource ?? "global",
      rule: s.presetRule,
    };
    const cc: CmdCtx = { s, ctx, cmd, rawArgs, activeTarget, profileLocation };
    const r_handleMenuStatus = await handleMenuStatus(cc);
    if (r_handleMenuStatus !== UNHANDLED) return r_handleMenuStatus;
    const r_handleConfigurationFamily = await handleConfigurationFamily(cc);
    if (r_handleConfigurationFamily !== UNHANDLED) return r_handleConfigurationFamily;
    const r_handleExploreFamily = await handleExploreFamily(cc);
    if (r_handleExploreFamily !== UNHANDLED) return r_handleExploreFamily;
    const r_handleEditsAssistant = await handleEditsAssistant(cc);
    if (r_handleEditsAssistant !== UNHANDLED) return r_handleEditsAssistant;
    const r_handleInterventionsCompaction = await handleInterventionsCompaction(cc);
    if (r_handleInterventionsCompaction !== UNHANDLED) return r_handleInterventionsCompaction;
    const r_handleProfileFamily = await handleProfileFamily(cc);
    if (r_handleProfileFamily !== UNHANDLED) return r_handleProfileFamily;
    const r_handleDynamicTools = await handleDynamicTools(cc);
    if (r_handleDynamicTools !== UNHANDLED) return r_handleDynamicTools;
    const r_handleMemoryEffort = await handleMemoryEffort(cc);
    if (r_handleMemoryEffort !== UNHANDLED) return r_handleMemoryEffort;
    const r_handleTelemetryCuesAccess = await handleTelemetryCuesAccess(cc);
    if (r_handleTelemetryCuesAccess !== UNHANDLED) return r_handleTelemetryCuesAccess;
    const r_handleTranscriptSkills = await handleTranscriptSkills(cc);
    if (r_handleTranscriptSkills !== UNHANDLED) return r_handleTranscriptSkills;
    const r_handleModeSetters = await handleModeSetters(cc);
    if (r_handleModeSetters !== UNHANDLED) return r_handleModeSetters;
    return handlePromptReset(cc);
  }
  pi.registerCommand("freehand", {
    description: R.commandDescription,
    async handler(args, ctx) {
      try {
        await handleCommand(args, ctx);
      } catch (e) {
        notifyUI(ctx, `Freehand command failed: ${String(e)}`, "warning");
      } finally {
        const active = get(ctx);
        if (active) {
          refreshStatus(ctx, active, modelKey(ctx), isMainAgent(ctx));
          await refreshPulse(ctx, active, isMainAgent(ctx), () => footer(ctx, active, R.pulseOptions(ctx, active)));
        }
      }
    },
  });
  return {
    handleRulesCommand,
    handlePresetCommand,
    canChoose,
    canEditSettings,
    isConfigurationCommand,
    workspaceTabForPage,
    configurationPage,
    handleConfiguration,
    handleStockCommand,
    handleCommand,
  };
}
