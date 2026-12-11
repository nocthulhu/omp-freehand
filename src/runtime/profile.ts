import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { lstatSync, unlinkSync, rmSync } from "node:fs";
import { join, isAbsolute, dirname, basename } from "node:path";

import { RULE_PRESETS, PRESET_OVERRIDE_KEYS, describeTargetPreset, configForTarget, exactConfigTarget, configuredTargetIds, hasExplicitGlobalSettings, readNativeSettings, writeNativeSetting, effectiveUi, loadMode, mergePreferences, resolveModeSettings, resolveReminderSettings, parseAgentScope, parseModelRules, parseCustomPresets, formatAgentScope, sessionPreset, resolvedPresetPreferences, routingWarnings, settingsConflictKeys, VERSION, isLegacyPreset } from "../settings.ts";
import type { NativeSettingWriter, ResolvedModeSettings, ResolvedReminderSettings, PluginSettingsApi, AgentScope, NativePreferences, SettingsSnapshot, RulePreset, ModelRule, PresetTarget, RoutingInventory, CustomPresetMap } from "../settings.ts";
import { createFreehandReminderState, resetFreehandReminderState, observeFreehandAssistantMessage, claimFreehandReminders, freehandProgressReminderText, freehandContextReminderText } from "../reminders.ts";
import type { FreehandReminderState, FreehandContextReminderDetails } from "../reminders.ts";
import { usageFrom, resourceLedger, treeResources, footer, observePulse, reclaimableSummary, shouldAlertPulse, meterLine, meterDetails, measureContextEdit, latestRecordedRequest, cleanupEconomicsOf, rememberContextSource } from "../resources.ts";
import { resolveProfilePath, uiAvailable, compatibility } from "../compat.ts";
import type { ContextEditMeasurement, RecordedRequest, PulseObservation } from "../resources.ts";
import { prepareCached } from "../perf.ts";
import { safeText, updateStatus, clearUI, updateUiPulse, choose, chooseSettingsPage, choosePresetByGoal, managePresets, manageTargetConfigs, editNativeSettings, formatNativeSettingsReview, inactiveSettingNotes, confirmUI, controlCenter, notifyUI, finishWorkspaceDraft, workspacePresetAction } from "../ui.ts";
import type { NativeSettingChange, SettingsPage, PresetManagerResult } from "../ui.ts";
import { openSettingsWorkspace } from "../settings-workspace.ts";
import type { WorkspaceAction, WorkspaceActionOptions, WorkspaceTab } from "../settings-workspace.ts";
import { explainConfiguration } from "../guidance.ts";
import { TOOL, ENTRY, KEEP, OMP_COORDINATION_TOOLS, OMP_CHECKPOINT_TOOLS, MEMORY_TOOLS, isRestricted, validateCustomTools, BATCH_ENTRY, EFFORTS, isEffort, modelKey, effortChoices, readProfile, saveProfile, sampleTurn, liveReport, breakdown, finite } from "../common.ts";
import type { Profile, Edit, Result, PromptMode, Effort, AssistantRow, State, SavedProfile } from "../common.ts";
import { isResult, textOf, searchRecordedText, textOnly, readEdits, scanContextBranch, digest, markerFor, ASSISTANT_ID, assistantIdentity, assistantBlocks, recordedAssistants, assistantAllowed, assistantCandidates, replayBytes, assistantInspect, eligible, archivedResults, historySearch, outputDiscovery, cacheAwareness, contextGroups, discardTranscript, exportTranscript, prepareTranscriptEdits } from "../context.ts";
import { buildTranscript, writeTranscriptFile, readStructural, applyStructural, adoptTranscript, cacheEditDecision, emptyStructural, prepareTranscriptEdit, prepareTranscriptRange } from "../transcript.ts";
import { adaptiveCleanupAlertKey, cacheIsCold, cleanupSizeBucket, countRecordedRequests, formatTokenCount, textTokens } from "../context-economics.ts";
import type { CleanupEconomics } from "../context-economics.ts";
import type { TranscriptBuildCache, TranscriptDoc, AdoptResult } from "../transcript.ts";
import { stageTranscriptTransaction, settleTranscriptTransaction, transcriptRecovery, rollbackTranscriptTransaction } from "../transcript-journal.ts";
import { createCompletionCheck, parseCompletionCommand } from "../completion-check.ts";
import { operationHelp, modelDiscovery } from "../capabilities.ts";
import { stripProjectContext, prepareCatalog, prepareSelectedTactics, buildDescriptivePrompt, writeDescriptiveTemplate, DESCRIPTIVE_TEMPLATE_FILENAME } from "../prompt.ts";
import type { DescriptiveReport } from "../prompt.ts";
import { readInterventionSettings } from "../interventions.ts";
import { SETTING_DOCS } from "../setting-docs.ts";
import type { DocumentedSetting, SettingDoc } from "../setting-docs.ts";
import { createNativeAdapter, sessionFileName } from "../native.ts";
import type { NativeAdapter, NativeContext, PromptTemplateBinding } from "../native.ts";
import type { Runtime } from "./context.ts";

export function createToolProfile(R: Runtime) {
  const pi = R.pi;
  const native = R.native;
  const OMP_NOTES_TOOLS = R.OMP_NOTES_TOOLS;
  async function apply(s: State, profile: Profile, requestedCustom?:string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const original = isRestricted(s.profile) ? s.original.slice() : pi.getActiveTools().filter(t=>t!==TOOL);
    // Native + Lean also filters tools. Keep the OMP baseline's memory tools so
    // restoring Native memory (or turning off Freehand) can bring them back.
    if(s.profile==="context")for(const t of s.original)if(MEMORY_TOOLS.has(t)&&!original.includes(t))original.push(t);
    const custom=requestedCustom===undefined?s.customTools:validateCustomTools(requestedCustom);
    let native=original;
    // Each setting owns one thing. Memory exposure decides OMP's memory tools in every
    // profile; OMP's notes-backed context windows keep the tools they need in every
    // profile, so a tool profile never switches off an OMP compaction feature.
    const memory=(t:string)=>MEMORY_TOOLS.has(t);
    const keepNotes=s.ompNotes===true&&OMP_NOTES_TOOLS.every(t=>original.includes(t));
    if(profile==="context"&&s.memoryMode==="lean") native=original.filter(t=>!memory(t));
    if(profile==="hybrid") native=original.filter(t=>memory(t)?s.memoryMode==="native":KEEP.has(t));
    if(profile==="bash"){
      const checkpointPair=OMP_CHECKPOINT_TOOLS.every(t=>original.includes(t));
      native=original.filter(t=>t==="bash"||OMP_COORDINATION_TOOLS.has(t)||
        (checkpointPair&&OMP_CHECKPOINT_TOOLS.some(name=>name===t))||
        (keepNotes&&OMP_NOTES_TOOLS.includes(t))||(memory(t)&&s.memoryMode==="native"));
    }
    if((profile==="hybrid"||profile==="bash")&&!native.includes("bash")) throw new Error("Bash is unavailable; refusing restricted Bash-based mode.");
    if(profile==="custom") {
      if(!custom?.length) throw new Error("No custom toolset. Use /freehand tools custom <comma-separated exact tool names>.");
      const missing=custom.filter(t=>!original.includes(t));
      if(missing.length) throw new Error(`Tools not in the native baseline: ${missing.join(", ")}. Selection unchanged.`);
      native=original.filter(t=>(custom.includes(t)&&(!memory(t)||s.memoryMode==="native"))||t==="wait"||t==="yield");
    }
    // contextAccess=file: the transcript file is the only context surface, as in FreeHand.
    const desired=profile === "off" || s.contextAccess === "file" ? native : [...native, TOOL];
    const before=pi.getActiveTools();
    if(before.length!==desired.length||before.some((t,i)=>t!==desired[i]))await pi.setActiveTools(desired);
    // Commit our state only after the host accepts the selection.
    s.original=original;
    s.customTools=custom;
    s.profile=profile;
    s.dynamicGrant=undefined;
    s.layout=undefined;
    s.ambiguousIds=undefined;
    s.active=[];
    s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;
    if(profile==="off")s.assistantGrant=undefined;
    s.cleanupOpportunityOpen=false;
    s.promptReport=undefined; s.promptCache=undefined;
  }

  // Native selection only. Never activate a tool absent from the pre-filter
  // baseline or an exact, user-authorized session grant. No invocation wrapper.
  return { apply };
}
