import { execFile } from "node:child_process";
import { basename, join, isAbsolute, dirname, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash, randomUUID, Hash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync, chmodSync, rmSync } from "node:fs";

// ---- setting-docs.ts ----
// User-facing documentation for every plugin setting: the settings form, the
// fallback picker, and the manifest descriptions (`omp plugin config list`)
// are all generated from this table. `description` is the short option label;
// `detail` says exactly what the choice changes.
type ChoiceDoc = {readonly name:string;readonly description:string;readonly detail:string};
type SettingDoc = {readonly label:string;readonly help:string;readonly choices?:Readonly<Record<string,ChoiceDoc>>};

const inherit = (fallback:string):ChoiceDoc => ({
  name:"Inherit",
  description:"Use the preset or saved profile",
  detail:`Use the value from the active preset or your saved Freehand profile; with neither, ${fallback}.`,
});

const SETTING_DOCS = {
  preset:{
    label:"Preset",
    help:"A bundle of the settings below, applied to every agent Freehand runs in. Settings you set explicitly still override the preset. Agents and Models can give one agent or model its own preset; /freehand preset changes only the current session. Presets never grant reasoning-effort, assistant-editing or extra-tool permissions.",
    choices:{
      inherit:{name:"Inherit",description:"Keep the saved profile",detail:"No preset: use your saved Freehand profile (/freehand profile save) and the individual settings below; with no saved profile, Freehand adds its freehand_context tool and leaves the stock prompt alone."},
      stock:{name:"Stock OMP",description:"Freehand stays out completely",detail:"Freehand does nothing in the session: no freehand_context tool, no prompt changes, no meter or pulses, and no OMP setting overrides. The same as running without the plugin."},
      native:{name:"Native",description:"Stock prompt plus the context tool",detail:"Stock OMP prompt and full skill list, plus the freehand_context tool for inspecting and trimming context. Pulses only when you ask (/freehand pulse)."},
      balanced:{name:"Balanced",description:"Slightly shorter prompt, periodic pulse",detail:"Minimal prompt style (one stock tactics paragraph replaced), compact skill catalog, all native tools plus freehand_context, and a short resource pulse in the model's context every 8 turns."},
      autonomous:{name:"Autonomous",description:"Neutral workflow rules, periodic pulse",detail:"Freehand prompt style (recognized stock workflow rules replaced with short neutral ones; project rules kept), compact skill catalog, all native tools plus freehand_context, and a periodic pulse."},
      raw:{name:"Raw",description:"Fewest stock rules (experimental)",detail:"Like Autonomous, but the raw prompt style also shortens more stock policy lines. Experimental."},
      off:{name:"Off",description:"Loaded but inactive this session",detail:"Freehand stays loaded but inactive: native tools, stock prompt, no overrides. Unlike Stock OMP, /freehand commands in the session still work, so you can switch it back on."},
      freehand:{name:"Freehand",description:"FreeHand paper setup: bash and an editable transcript",detail:"The FreeHand paper setup. Only bash, wait and yield. OMP's prompt is replaced by a ~200-word runtime description (project context and skill catalog kept). The conversation is an editable transcript file. A neutral meter line each turn, no Freehand advice. Compaction only near the window limit (window minus 16,384 tokens). Todo reminders, TTSR and intent tracing off; raw bash output."},
      hybrid:{name:"Hybrid",description:"Freehand with core tools and the context tool",detail:"Same as Freehand, but keeps the core tools (bash, read, grep, write, task, …) and the memory tools, and offers both the freehand_context tool and the transcript file."},
    },
  },
  agents:{
    label:"Agents",
    help:"Which agents Freehand runs in, comma-separated: main (your session), all (every subagent), or subagent names such as task, scout, reviewer. Agents not listed run stock OMP. Add =preset to give an agent its own preset, e.g. main=freehand,task=hybrid,scout=stock; a subagent without its own preset uses all=…, then the global Preset. /freehand agents overrides this until OMP restarts.",
  },
  models:{
    label:"Models",
    help:"Presets by model, comma-separated pattern=preset, e.g. *deepseek-v4.1-flash*=stock,*opus-5.5*=freehand. A pattern matches the whole provider/model or the model id alone, case-insensitive; * matches anything. The first matching rule wins and beats the agent's preset, but never brings in an agent that Agents leaves out. Switching models re-applies the rules at the next prompt. Empty means no model rules.",
  },
  promptMode:{
    label:"Prompt style",
    help:"How Freehand changes OMP's system prompt. Every style except Descriptive edits only exactly recognized stock text and leaves the prompt unchanged if OMP's wording differs. An explicit --system-prompt-template always wins.",
    choices:{
      inherit:inherit("Normal"),
      normal:{name:"Normal",description:"Stock OMP prompt",detail:"OMP's system prompt, unchanged."},
      minimal:{name:"Minimal",description:"One tactics paragraph replaced",detail:"Replaces OMP's General tactics paragraph (batching, direct entry, single-pass edits) with one neutral sentence; everything else stays stock."},
      freehand:{name:"Freehand",description:"Neutral workflow rules",detail:"Minimal, plus recognized stock workflow rules (exploration, delegation, verification, delivery) replaced with short neutral versions. Unknown lines, tool docs and project rules are kept."},
      raw:{name:"Raw",description:"Fewest stock rules (experimental)",detail:"Freehand, plus more stock policy lines shortened. Experimental."},
      descriptive:{name:"Descriptive",description:"Short runtime description replaces the prompt",detail:"Replaces OMP's whole harness prompt with a ~200-word description of the runtime (tools, transcript file, meter), with no workflow rules or reminders. Project context and skills follow unless switched off. Applied as a session-only prompt template for the current model."},
    },
  },
  promptProjectContext:{
    label:"Project context",
    help:"Descriptive prompt style only: whether your AGENTS.md, project context, user rules and workstation info stay in the prompt after the runtime description.",
    choices:{
      "true":{name:"Keep",description:"Keep project and user context",detail:"The runtime description is followed by your project and user context, as in the stock prompt."},
      "false":{name:"Omit",description:"Runtime description only",detail:"Only the runtime description (and the skill list, if on); project rules and user instructions are left out."},
    },
  },
  toolProfile:{
    label:"Tool access",
    help:"Which of the tools OMP enabled the model may use. Freehand only removes tools; it never adds one OMP did not enable. Explicit extra-tool grants (/freehand dynamic) are separate.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"All OMP tools plus freehand_context",detail:"Every tool OMP enabled, plus freehand_context."},
      hybrid:{name:"Hybrid",description:"Core tools plus freehand_context",detail:"Only bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind (plus memory tools if Memory tools is Native), plus freehand_context."},
      bash:{name:"Bash",description:"Bash only",detail:"Only bash, wait and yield, plus freehand_context unless Context access is Transcript file."},
      off:{name:"Off",description:"Freehand inactive; native tools",detail:"Native tools only, and Freehand's prompt changes and overrides are off for the session."},
    },
  },
  memoryMode:{
    label:"Memory tools",
    help:"Hybrid tool access only: whether the memory tools stay. Stored memories and OMP's memory settings are unchanged.",
    choices:{
      inherit:inherit("Lean"),
      native:{name:"Native",description:"Keep memory tools",detail:"Keeps recall, retain, reflect, memory_edit, learn and manage_skill in the hybrid tool set."},
      lean:{name:"Lean",description:"Drop memory tools",detail:"Removes those memory tools from the hybrid tool set."},
    },
  },
  skillMode:{
    label:"Skill list",
    help:"How skills appear in the system prompt. Skills stay loadable through skill:// in every mode.",
    choices:{
      inherit:inherit("Full"),
      catalog:{name:"Catalog",description:"One line per skill",detail:"The prompt's skill section is replaced by a compact name: description list, checked against OMP's skill registry; left unchanged if they disagree."},
      full:{name:"Full",description:"OMP's skill section",detail:"OMP's skill section, unchanged."},
      off:{name:"Off",description:"No skill list",detail:"Sets OMP's skillful=false for the session, so no skill list is in the prompt."},
    },
  },
  telemetry:{
    label:"Telemetry",
    help:"What resource information Freehand shows the model or you. Pulses report context size, recorded cost, cache share and reclaimable tool output; numbers OMP has not reported are shown as unknown, never zero.",
    choices:{
      inherit:inherit("Manual"),
      manual:{name:"Manual",description:"Only on request",detail:"Adds nothing to the model's context; use /freehand pulse or freehand_context action=pulse."},
      auto:{name:"Auto",description:"Pulse every few turns",detail:"Adds a short [FH pulse] line to the model's context every Pulse interval turns."},
      adaptive:{name:"Adaptive",description:"Pulse only when it matters",detail:"Adds a pulse only when context passes Pressure threshold, large tool outputs accumulate, or the cache went cold after a model switch."},
      ui:{name:"UI only",description:"Widget for you, nothing for the model",detail:"Shows the pulse in a local widget; the model sees nothing."},
      meter:{name:"Meter",description:"Neutral meter line, no advice",detail:"Attaches a neutral meter line (no advice) to tool results every Pulse interval turns, as in the FreeHand paper; a final reply's line arrives with your next prompt. Format: Meter style."},
    },
  },
  telemetryInterval:{
    label:"Pulse interval",
    help:"Completed turns between automatic pulses or meter lines, 1-128 (1 = every turn). If unset, a meter shows every turn and pulses every 8 turns.",
  },
  meterStyle:{
    label:"Meter style",
    help:"The meter line's format. Only used when Telemetry is Meter; both show the same numbers.",
    choices:{
      inherit:inherit("Percent"),
      freehand:{name:"Freehand",description:"FreeHand's status line",detail:"[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed. Turns count up from 1 across the session; context is the last request's input."},
      percent:{name:"Percent",description:"Compact line with context percent",detail:"[meter] turn 12 | ctx 84k/1M (8.4%) | tok … cached …% | $0.84 | elapsed."},
    },
  },
  cues:{
    label:"Policy cues",
    help:"Whether Freehand adds its own guidance. Tools and data stay available either way.",
    choices:{
      inherit:inherit("On"),
      on:{name:"On",description:"Add Freehand guidance",detail:"Appends a short paragraph to the system prompt each request explaining the freehand_context actions, and pulses include suggestions (which results look reclaimable)."},
      off:{name:"Off",description:"Data only",detail:"No guidance paragraph; automatic pulses become plain meter lines with numbers only, and adaptive pulses stop."},
    },
  },
  contextAccess:{
    label:"Context access",
    help:"How the model can edit its own context. Edits never delete history: they are saved as reversible overlays applied to what the model is sent.",
    choices:{
      inherit:inherit("Tool"),
      tool:{name:"Tool",description:"freehand_context tool",detail:"The model trims context with the freehand_context tool (inspect, drop, shorten, recall, restore)."},
      file:{name:"Transcript file",description:"Editable transcript file only",detail:"No freehand_context tool. Each turn the conversation is written to local://freehand-transcript.json; the model edits it with its normal file tools and Freehand applies the edits before the next request (FreeHand paper)."},
      both:{name:"Tool + file",description:"Tool and transcript file",detail:"Both the freehand_context tool and the transcript file."},
    },
  },
  transcriptScope:{
    label:"Transcript scope",
    help:"What the model may change in the transcript file. Real messages are never reordered, and ids and roles cannot change.",
    choices:{
      inherit:inherit("Safe"),
      safe:{name:"Safe",description:"Tool results and notes",detail:"Shorten or drop tool results, omit whole tool-call groups, and add, edit or delete notes. Your messages and the model's text are read-only."},
      full:{name:"Full",description:"Also user and assistant text",detail:"Everything in Safe, plus shortening user and assistant text and moving notes."},
    },
  },
  editTiming:{
    label:"Edit timing",
    help:"When the model's transcript-file edits reach the model. An edit changes history from that point on, so the provider's prompt cache is rebuilt from there.",
    choices:{
      inherit:inherit("Immediate"),
      immediate:{name:"Immediate",description:"Apply at the next request",detail:"Every edit applies at the next request, as in FreeHand."},
      "cache-aware":{name:"Cache-aware",description:"Hold edits that cost more than they save",detail:"While the cache is warm (same model, last request under 5 minutes ago), an edit is held unless it touches only the last ~8k tokens or the tokens it removes pay back the cache rebuild within 10 requests. Held edits apply once the cache goes cold or they pay off."},
    },
  },
  contextEditing:{
    label:"Context edits",
    help:"Whether saved context edits (drops, shortenings, transcript edits) are applied to what the model is sent.",
    choices:{
      inherit:inherit("Enabled"),
      enabled:{name:"Enabled",description:"Apply saved edits",detail:"Saved edits are applied."},
      paused:{name:"Paused",description:"Send original history",detail:"The model sees the original history; edits stay saved and apply again when re-enabled (/freehand edits resume)."},
    },
  },
  compaction:{
    label:"Compaction",
    help:"When OMP summarizes old history to free context. Freehand changes OMP's compaction settings for the session only; manual /compact and overflow recovery always work.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"OMP's compaction settings",detail:"OMP's own compaction settings, unchanged."},
      "last-resort":{name:"Last resort",description:"Compact only near full",detail:"Sets compaction.thresholdPercent to Last-resort reserve (default 95%), turns off idle compaction and per-model thresholds, and pins cache warming to keepalive so a long tool call cannot trigger compaction."},
      freehand:{name:"FreeHand",description:"Compact at window minus 16,384 tokens",detail:"Sets compaction.thresholdTokens to the model's context window minus 16,384 (983,616 for a 1,000,000-token window), recalculated when you switch models; like Last resort, it also turns off idle compaction and per-model thresholds and pins cache warming to keepalive. Falls back to Last resort if the window is unknown."},
    },
  },
  compactionReserve:{
    label:"Last-resort reserve",
    help:"Context percent at which Last resort compaction triggers, 50-99. Also used when FreeHand compaction cannot read the window.",
  },
  reminders:{
    label:"Todo reminders",
    help:"OMP's todo reminders and mid-run nudges, which add messages telling the model to update or finish its todo list.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"As OMP is configured",detail:"Leaves both settings as OMP has them."},
      off:{name:"Off",description:"No reminders or nudges",detail:"Sets todo.reminders=false and todo.midRunNudges=off for the session."},
    },
  },
  ttsr:{
    label:"TTSR",
    help:"Time-Traveling Stream Rules: OMP watches the model's output and interrupts it with a rule reminder when it matches a rule.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"As OMP is configured",detail:"Leaves stream rules as OMP has them."},
      off:{name:"Off",description:"No stream-rule interruptions",detail:"Sets ttsr.enabled=false for the session."},
    },
  },
  intentTracing:{
    label:"Intent tracing",
    help:"OMP asks the model for a short intent label with every tool call.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"As OMP is configured",detail:"Leaves intent tracing as OMP has it."},
      off:{name:"Off",description:"No intent labels",detail:"Sets tools.intentTracing=false for the session; tool calls no longer carry the label."},
    },
  },
  bashOutput:{
    label:"Bash output",
    help:"How shell command output reaches the model: through OMP's output minimizer and line-width cap, or exactly as printed.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"OMP's minimizer and line cap",detail:"OMP's shell minimizer may rewrite noisy commands to condense their output, and long lines are cut at OMP's column limit."},
      raw:{name:"Raw",description:"Output as printed",detail:"Sets shellMinimizer.enabled=false and tools.outputMaxColumns=0 for the session: commands run as written and lines are not cut. OMP's overall output size limits still apply."},
    },
  },
  autoPrune:{
    label:"Auto-prune",
    help:"OMP's automatic removal of stale tool output, done at cache-safe points.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"OMP prunes stale output",detail:"OMP drops older reads of a file once it is read again and drops useless tool results."},
      off:{name:"Off",description:"Only the model prunes",detail:"Sets compaction.supersedeReads=false and compaction.dropUseless=false for the session; context shrinks only through the model's own edits or compaction."},
    },
  },
  discovery:{
    label:"Tool discovery",
    help:"How freehand_context is offered to the model. Takes effect after restarting OMP.",
    choices:{
      inherit:inherit("Essential"),
      essential:{name:"Essential",description:"Always listed",detail:"freehand_context is always in the model's tool list."},
      discoverable:{name:"Discoverable",description:"Found on demand",detail:"freehand_context is hidden until the model looks it up through OMP's tool discovery, which saves prompt space."},
    },
  },
  pressureThreshold:{
    label:"Pressure threshold",
    help:"Context percent at which Adaptive telemetry adds a pulse and pulses list reclaimable tool results, 0-95 in steps of 5. 0 turns off only this trigger; large-output and cold-cache pulses still happen.",
  },
  statusIndicator:{
    label:"Status bar",
    help:"A compact FH entry in OMP's status bar (interactive sessions only).",
    choices:{
      "true":{name:"On",description:"Show FH status",detail:"Shows FH: with the prompt style, any effort ceiling, and paused when context edits are paused."},
      "false":{name:"Off",description:"Hide FH status",detail:"No status bar entry."},
    },
  },
  quietStartup:{
    label:"Quiet startup",
    help:"The notice Freehand shows when a session starts.",
    choices:{
      "true":{name:"On",description:"No startup notice",detail:"No routine notice; warnings still appear."},
      "false":{name:"Off",description:"Show startup notice",detail:"Shows Freehand's mode and effort grant at session start."},
    },
  },
  promptCache:{
    label:"Prompt cache",
    help:"Reuses Freehand's own prompt and skill-list rewriting within a session when the prompt is unchanged. Local CPU work only; it does not affect the provider's prompt cache or what the model sees.",
    choices:{
      "true":{name:"On",description:"Reuse rewrites",detail:"Reuses the last rewrite when the prompt and skill registry are identical."},
      "false":{name:"Off",description:"Rewrite every request",detail:"Recomputes the rewrite every request."},
    },
  },
} as const satisfies Record<string,SettingDoc>;

type DocumentedSetting = keyof typeof SETTING_DOCS;
// Help plus every choice's detail, as one plain-text paragraph.
function settingHelp(key:DocumentedSetting):string {
  const doc:SettingDoc=SETTING_DOCS[key];
  if(!doc.choices)return doc.help;
  return `${doc.help} ${Object.values(doc.choices).map(choice=>`${choice.name}: ${choice.detail}`).join(" ")}`;
}
// The manifest description: help plus every value and what it changes.
function schemaDescription(key:DocumentedSetting):string {
  const doc:SettingDoc=SETTING_DOCS[key];
  if(!doc.choices)return doc.help;
  return `${doc.help} ${Object.entries(doc.choices).map(([value,choice])=>`${value}: ${choice.detail}`).join(" ")}`;
}

// ---- settings.ts ----
// V40: Native plugin configuration. OMP owns reading/merging/writing its settings.
// This adapter only consumes allowlisted preference fields. Neither project settings
// nor a preset can create an effort grant, an assistant grant, or a dynamic tool grant.
const PLUGIN_NAME = "omp-freehand";
// Presets a session can resolve to. stock means Freehand stays out of that
// session entirely (stock OMP prompt, tools, and settings).
const RULE_PRESETS = ["stock","native","balanced","autonomous","raw","off","freehand","hybrid"] as const;
type RulePreset = typeof RULE_PRESETS[number];
const SETTINGS_SCHEMA = {
  preset:{type:"enum",values:["inherit",...RULE_PRESETS],default:"inherit",description:schemaDescription("preset")},
  promptMode:{type:"enum",values:["inherit","normal","minimal","freehand","descriptive","raw"],default:"inherit",description:schemaDescription("promptMode")},
  promptProjectContext:{type:"boolean",default:true,description:schemaDescription("promptProjectContext")},
  toolProfile:{type:"enum",values:["inherit","native","hybrid","bash","off"],default:"inherit",description:schemaDescription("toolProfile")},
  agents:{type:"string",default:"main",description:schemaDescription("agents")},
  models:{type:"string",default:"",description:schemaDescription("models")},
  skillMode:{type:"enum",values:["inherit","catalog","full","off"],default:"inherit",description:schemaDescription("skillMode")},
  memoryMode:{type:"enum",values:["inherit","native","lean"],default:"inherit",description:schemaDescription("memoryMode")},
  cues:{type:"enum",values:["inherit","on","off"],default:"inherit",description:schemaDescription("cues")},
  reminders:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("reminders")},
  ttsr:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("ttsr")},
  intentTracing:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("intentTracing")},
  bashOutput:{type:"enum",values:["inherit","native","raw"],default:"inherit",description:schemaDescription("bashOutput")},
  autoPrune:{type:"enum",values:["inherit","native","off"],default:"inherit",description:schemaDescription("autoPrune")},
  telemetry:{type:"enum",values:["inherit","manual","auto","adaptive","ui","meter"],default:"inherit",description:schemaDescription("telemetry")},
  meterStyle:{type:"enum",values:["inherit","freehand","percent"],default:"inherit",description:schemaDescription("meterStyle")},
  editTiming:{type:"enum",values:["inherit","immediate","cache-aware"],default:"inherit",description:schemaDescription("editTiming")},
  telemetryInterval:{type:"number",min:1,max:128,step:1,default:8,description:schemaDescription("telemetryInterval")},
  contextAccess:{type:"enum",values:["inherit","tool","file","both"],default:"inherit",description:schemaDescription("contextAccess")},
  transcriptScope:{type:"enum",values:["inherit","safe","full"],default:"inherit",description:schemaDescription("transcriptScope")},
  contextEditing:{type:"enum",values:["inherit","enabled","paused"],default:"inherit",description:schemaDescription("contextEditing")},
  discovery:{type:"enum",values:["inherit","essential","discoverable"],default:"inherit",description:schemaDescription("discovery")},
  compaction:{type:"enum",values:["inherit","native","last-resort","freehand"],default:"inherit",description:schemaDescription("compaction")},
  compactionReserve:{type:"number",min:50,max:99,step:1,default:95,description:schemaDescription("compactionReserve")},
  statusIndicator:{type:"boolean",default:true,description:schemaDescription("statusIndicator")},
  quietStartup:{type:"boolean",default:true,description:schemaDescription("quietStartup")},
  promptCache:{type:"boolean",default:true,description:schemaDescription("promptCache")},
  pressureThreshold:{type:"number",min:0,max:95,step:5,default:60,description:schemaDescription("pressureThreshold")},
} as const;
type NativePreferences = Partial<{-readonly [K in keyof typeof SETTINGS_SCHEMA]:string|number|boolean}>;
type NativeSettingKey = keyof typeof SETTINGS_SCHEMA;
type NativeSettingValue = string|number|boolean;
type NativeSettingWriter = (name:string,cwd:string,key:NativeSettingKey,value:NativeSettingValue)=>Promise<void>;
type SettingsSnapshot = {status:"native"|"unavailable"|"invalid"|"standalone"; preferences:NativePreferences; ignored:string[]; reason?:string; transport?:"native-api"|"native-cli"|"injected"};
type CueMode = "on"|"off";
type ContextAccess = "tool"|"file"|"both";
type TranscriptScope = "safe"|"full";
type CompactionMode = "native"|"last-resort"|"freehand";
type RemindersMode = "native"|"off";
type TtsrMode = "native"|"off";
type IntentTracingMode = "native"|"off";
type BashOutputMode = "native"|"raw";
type AutoPruneMode = "native"|"off";
type MeterStyle = "freehand"|"percent";
type EditTiming = "immediate"|"cache-aware";
type ResolvedModeSettings = {cues:CueMode;meter:boolean;meterStyle:MeterStyle;editTiming:EditTiming;contextAccess:ContextAccess;transcriptScope:TranscriptScope;compactionMode:CompactionMode;compactionReserve:number;promptProjectContext:boolean;reminders:RemindersMode;ttsr:TtsrMode;intentTracing:IntentTracingMode;bashOutput:BashOutputMode;autoPrune:AutoPruneMode};
// Structural base for per-model/profile defaults. Missing or "inherit" native
type ModeSettingsBase = Partial<ResolvedModeSettings>&{telemetry?:string;compaction?:"native"|"last-resort"|"freehand"};
function resolveModeSettings(p:NativePreferences,base?:ModeSettingsBase|null):ResolvedModeSettings {
  const preset=typeof p.preset==="string"&&Object.prototype.hasOwnProperty.call(PRESETS,p.preset)?PRESETS[p.preset as keyof typeof PRESETS]:null;
  const b:ModeSettingsBase={...(base??{}),...(preset??{})};
  const cues:CueMode=p.cues==="on"||p.cues==="off"?p.cues:b.cues==="on"||b.cues==="off"?b.cues:"on";
  const telemetry=typeof p.telemetry==="string"&&p.telemetry!=="inherit"?p.telemetry:null;
  const meter=telemetry!==null?telemetry==="meter":typeof b.meter==="boolean"?b.meter:typeof b.telemetry==="string"&&b.telemetry!=="inherit"?b.telemetry==="meter":false;
  const contextAccess:ContextAccess=p.contextAccess==="tool"||p.contextAccess==="file"||p.contextAccess==="both"?p.contextAccess:b.contextAccess==="tool"||b.contextAccess==="file"||b.contextAccess==="both"?b.contextAccess:"tool";
  const compactionAllowed=(v:unknown):v is CompactionMode=>v==="native"||v==="last-resort"||v==="freehand";
  const compactionMode:CompactionMode=compactionAllowed(p.compaction)?p.compaction:compactionAllowed(b.compactionMode)?b.compactionMode:compactionAllowed(b.compaction)?b.compaction:"native";
  const transcriptScope:TranscriptScope=p.transcriptScope==="safe"||p.transcriptScope==="full"?p.transcriptScope:b.transcriptScope==="safe"||b.transcriptScope==="full"?b.transcriptScope:"safe";
  const reserve=(v:unknown):v is number=>typeof v==="number"&&Number.isInteger(v)&&v>=50&&v<=99;
  const compactionReserve=reserve(p.compactionReserve)?p.compactionReserve:reserve(b.compactionReserve)?b.compactionReserve:95;
  const promptProjectContext=typeof p.promptProjectContext==="boolean"?p.promptProjectContext:typeof b.promptProjectContext==="boolean"?b.promptProjectContext:true;
  const reminders:RemindersMode=p.reminders==="off"?"off":p.reminders==="native"?"native":b.reminders==="off"?"off":"native";
  const ttsr:TtsrMode=p.ttsr==="off"?"off":p.ttsr==="native"?"native":b.ttsr==="off"?"off":"native";
  const intentTracing:IntentTracingMode=p.intentTracing==="off"?"off":p.intentTracing==="native"?"native":b.intentTracing==="off"?"off":"native";
  const bashOutput:BashOutputMode=p.bashOutput==="raw"?"raw":p.bashOutput==="native"?"native":b.bashOutput==="raw"?"raw":"native";
  const autoPrune:AutoPruneMode=p.autoPrune==="off"?"off":p.autoPrune==="native"?"native":b.autoPrune==="off"?"off":"native";
  const meterStyle:MeterStyle=p.meterStyle==="freehand"?"freehand":p.meterStyle==="percent"?"percent":b.meterStyle==="freehand"?"freehand":"percent";
  const editTiming:EditTiming=p.editTiming==="cache-aware"?"cache-aware":p.editTiming==="immediate"?"immediate":b.editTiming==="cache-aware"?"cache-aware":"immediate";
  return {cues,meter,meterStyle,editTiming,contextAccess,transcriptScope,compactionMode,compactionReserve,promptProjectContext,reminders,ttsr,intentTracing,bashOutput,autoPrune};
}
const DEFAULT_UI = {telemetryInterval:8,statusIndicator:true,quietStartup:true,promptCache:true,uiTelemetry:false,adaptiveTelemetry:false,pressureThreshold:60,cues:"on" as CueMode,meter:false,meterStyle:"percent" as MeterStyle,editTiming:"immediate" as EditTiming,contextAccess:"tool" as ContextAccess,transcriptScope:"safe" as TranscriptScope,compactionMode:"native" as CompactionMode,compactionReserve:95,promptProjectContext:true,reminders:"native" as RemindersMode,ttsr:"native" as TtsrMode,intentTracing:"native" as IntentTracingMode,bashOutput:"native" as BashOutputMode,autoPrune:"native" as AutoPruneMode} as const;
const PRESETS = {
  native:{profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
  balanced:{profile:"context",promptMode:"minimal",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  autonomous:{profile:"context",promptMode:"freehand",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  raw:{profile:"context",promptMode:"raw",skillMode:"catalog",memoryMode:"native",autoTelemetry:true},
  off:{profile:"off",promptMode:"normal",skillMode:"full",memoryMode:"native",autoTelemetry:false},
  // True Freehand: bash-only native surface, descriptive prompt, transcript
  // and FreeHand compaction (window - 16384), raw bash output. Presets never create grants.
  freehand:{profile:"bash",promptMode:"descriptive",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,telemetry:"meter",meter:true,cues:"off",contextAccess:"file",transcriptScope:"safe",compaction:"freehand",compactionMode:"freehand",compactionReserve:95,promptProjectContext:true,reminders:"off",ttsr:"off",intentTracing:"off",bashOutput:"raw",autoPrune:"native",meterStyle:"freehand",editTiming:"immediate"},
  hybrid:{profile:"hybrid",promptMode:"descriptive",skillMode:"catalog",memoryMode:"native",autoTelemetry:true,telemetry:"meter",meter:true,cues:"off",contextAccess:"both",transcriptScope:"safe",compaction:"freehand",compactionMode:"freehand",compactionReserve:95,promptProjectContext:true,reminders:"off",ttsr:"off",intentTracing:"off",bashOutput:"raw",autoPrune:"native",meterStyle:"freehand",editTiming:"immediate"},
} as const;
type NativeSettingField = (typeof SETTINGS_SCHEMA)[NativeSettingKey];
type AgentScope = {main:boolean;all:boolean;names:string[];presets:Record<string,RulePreset>};
const isRulePreset=(v:string):v is RulePreset=>(RULE_PRESETS as readonly string[]).includes(v);
function parseAgentScope(text:unknown):AgentScope|{error:string} {
  if(typeof text!=="string")return {error:"Use a comma-separated list of main, all, or subagent names."};
  const tokens=text.split(",").map(token=>token.trim().toLowerCase()).filter(Boolean);
  if(!tokens.length)return {error:"Use at least one of main, all, or a subagent name."};
  const names:string[]=[],presets:Record<string,RulePreset>={};
  for(const token of tokens){
    const [rawName,rawPreset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||!/^[a-z0-9_-]+$/.test(rawName))return {error:`Invalid agent token "${token}"; use lowercase letters, digits, _ or -, optionally followed by =preset.`};
    if(rawPreset!==undefined){
      if(!isRulePreset(rawPreset))return {error:`Unknown preset "${rawPreset}" for ${rawName}; use one of ${RULE_PRESETS.join(", ")}.`};
      if(presets[rawName]&&presets[rawName]!==rawPreset)return {error:`${rawName} has two presets.`};
      presets[rawName]=rawPreset;
    }
    if(!names.includes(rawName))names.push(rawName);
  }
  return {main:names.includes("main"),all:names.includes("all"),names:names.filter(name=>name!=="main"&&name!=="all"),presets};
}
function formatAgentScope(scope:AgentScope):string {
  const names=[...(scope.main?["main"]:[]),...(scope.all?["all"]:[]),...scope.names];
  return names.map(name=>scope.presets[name]?`${name}=${scope.presets[name]}`:name).join(",")||"main";
}
type ModelRule = {pattern:string;preset:RulePreset};
function parseModelRules(text:unknown):ModelRule[]|{error:string} {
  if(typeof text!=="string")return {error:"Use comma-separated pattern=preset rules."};
  const rules:ModelRule[]=[];
  for(const token of text.split(",").map(part=>part.trim().toLowerCase()).filter(Boolean)){
    const [pattern,preset,...rest]=token.split("=").map(part=>part.trim());
    if(rest.length||preset===undefined||!pattern)return {error:`Invalid model rule "${token}"; use pattern=preset.`};
    if(!/^[a-z0-9._:@/*+-]+$/.test(pattern))return {error:`Invalid model pattern "${pattern}"; use letters, digits, . _ : @ / + - and *.`};
    if(!isRulePreset(preset))return {error:`Unknown preset "${preset}" for ${pattern}; use one of ${RULE_PRESETS.join(", ")}.`};
    rules.push({pattern,preset});
  }
  return rules;
}
// A pattern matches the whole provider/model key or the model id alone.
function matchModelRule(rules:readonly ModelRule[],model:string|null|undefined):ModelRule|undefined {
  if(!model)return undefined;
  const key=model.toLowerCase(),id=key.slice(key.indexOf("/")+1);
  return rules.find(rule=>{
    const re=new RegExp(`^${rule.pattern.split("*").map(part=>part.replace(/[.+?^${}()|[\]\\]/g,"\\$&")).join(".*")}$`);
    return re.test(key)||re.test(id);
  });
}
function agentInScope(scope:AgentScope,agent:{kind?:string;name?:string}|null|undefined):boolean {
  if(!scope||typeof scope!=="object"||"error" in scope)return false;
  if(!agent)return false;
  if(agent.kind==="main")return scope.main;
  if(agent.kind!=="sub")return false;
  const name=typeof agent.name==="string"?agent.name.trim().toLowerCase():"";
  if(!name||name==="advisor")return false;
  return scope.all||scope.names.includes(name);
}
// The preset a session runs: stock outside the agent scope; otherwise the first
// matching model rule, then the agent's own preset (a subagent falls back to
// all=), then the global preset. "inherit" keeps the saved profile.
type PresetTarget = {preset:RulePreset|"inherit";source:"session"|"scope"|"model"|"agent"|"global"};
function sessionPreset(scope:AgentScope,rules:readonly ModelRule[],agent:{kind?:string;name?:string}|null|undefined,model:string|null|undefined,global:unknown):PresetTarget {
  if(!agentInScope(scope,agent))return {preset:"stock",source:"scope"};
  const rule=matchModelRule(rules,model);
  if(rule)return {preset:rule.preset,source:"model"};
  const name=agent?.kind==="main"?"main":typeof agent?.name==="string"?agent.name.trim().toLowerCase():"";
  const own=scope.presets[name]??(agent?.kind==="sub"?scope.presets.all:undefined);
  if(own)return {preset:own,source:"agent"};
  return {preset:typeof global==="string"&&isRulePreset(global)?global:"inherit",source:"global"};
}
// Text settings carry their own grammar; null means valid.
function nativeTextError(key:NativeSettingKey,text:string):string|null {
  const parsed=key==="models"?parseModelRules(text):parseAgentScope(text);
  return "error" in parsed?parsed.error:null;
}
function nativeSettingValueValid(key:NativeSettingKey,field:NativeSettingField,v:unknown):boolean {
  if(field.type==="enum")return typeof v==="string"&&(field.values as readonly string[]).includes(v);
  if(field.type==="boolean")return typeof v==="boolean";
  if(field.type==="string")return typeof v==="string"&&nativeTextError(key,v)===null;
  return typeof v==="number"&&Number.isInteger(v)&&v>=field.min&&v<=field.max;
}
function validateNativePreferences(value:unknown):SettingsSnapshot {
  if(!value||typeof value!=="object"||Array.isArray(value))return {status:"invalid",preferences:{},ignored:[],reason:"Native reader did not return a settings object."};
  const preferences:NativePreferences={},ignored:string[]=[];
  for(const key of Object.keys(SETTINGS_SCHEMA) as (keyof typeof SETTINGS_SCHEMA)[]) {
    if(!Object.prototype.hasOwnProperty.call(value,key))continue;
    const field=SETTINGS_SCHEMA[key],v=(value as Record<string,unknown>)[key];
    const ok=nativeSettingValueValid(key,field,v);
    if(ok)preferences[key]=v as any; else ignored.push(key);
  }
  // Unknown keys, including grants, deliberately never enter the projection.
  return {status:"native",preferences,ignored};
}
async function readThroughNativeCli(cwd:string):Promise<unknown> {
  // Only a known native executable by default. PATH fallback requires explicit
  // operator opt-in. Never invoke a shell, write settings, or launch inference.
  const direct=/^omp(?:\.exe)?$/i.test(basename(process.execPath));
  if(!direct&&process.env.OMP_FREEHAND_NATIVE_CLI!=="1")throw new Error("No verified native executable");
  // Do not accidentally read another profile when a CLI --profile is present.
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const executable=direct?process.execPath:"omp";
  const raw=await new Promise<string>((resolve,reject)=>execFile(executable,["plugin","config","list",PLUGIN_NAME,"--json"],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error,stdout)=>error?reject(error):resolve(stdout)));
  const parsed=JSON.parse(raw.replace(/^\uFEFF/,""));
  if(!parsed||typeof parsed.settings!=="object"||Array.isArray(parsed.settings)||parsed.schema?.preset?.type!=="enum"||parsed.schema?.telemetry?.type!=="enum")throw new Error("Native CLI response schema mismatch");
  return parsed.settings;
}
async function writeThroughNativeCli(cwd:string,key:NativeSettingKey,value:NativeSettingValue):Promise<void> {
  // Same verified-executable and profile-scope rules as the read fallback.
  const direct=/^omp(?:\.exe)?$/i.test(basename(process.execPath));
  if(!direct&&process.env.OMP_FREEHAND_NATIVE_CLI!=="1")throw new Error("No verified native executable");
  if(process.argv.some(a=>a==="--profile"||a.startsWith("--profile=")))throw new Error("Explicit profile scope cannot be guaranteed");
  const executable=direct?process.execPath:"omp";
  const pending=Promise.withResolvers<void>();
  execFile(executable,["plugin","config","set",PLUGIN_NAME,key,String(value)],{cwd,timeout:5000,maxBuffer:256*1024,windowsHide:true,encoding:"utf8",shell:false},(error)=>error?pending.reject(error):pending.resolve());
  await pending.promise;
}
// OMP's plugin settings API (extensibility/plugins), supplied by the plugin entry
// through static imports that OMP maps to its live modules.
type PluginSettingsApi = {
  getPluginSettings?: (name:string,cwd:string)=>Promise<unknown>;
  PluginManager?: new (cwd:string)=>{setPluginSetting(name:string,key:string,value:unknown):Promise<unknown>};
};
async function readNativeSettings(cwd:string,enabled:boolean,reader?: (name:string,cwd:string)=>Promise<unknown>,api?:PluginSettingsApi):Promise<SettingsSnapshot> {
  if(!enabled)return {status:"standalone",preferences:{},ignored:[]};
  if(typeof cwd!=="string"||!cwd)return {status:"unavailable",preferences:{},ignored:[],reason:"No native project scope."};
  if(reader){try{return {...validateNativePreferences(await reader(PLUGIN_NAME,cwd)),transport:"injected"};}catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native settings reader failed."};}}
  try {
    if(typeof api?.getPluginSettings!=="function")throw new Error("Native reader not provided");
    return {...validateNativePreferences(await api.getPluginSettings(PLUGIN_NAME,cwd)),transport:"native-api"};
  } catch {
    try{return {...validateNativePreferences(await readThroughNativeCli(cwd)),transport:"native-cli"};}
    catch{return {status:"unavailable",preferences:{},ignored:[],reason:"Native plugin settings API and verified CLI fallback unavailable. Legacy profile remains authoritative; no lockfile fallback or writes."};}
  }
}
// PluginManager.setPluginSetting writes the user plugin runtime config; reads
// still merge project plugin overrides above it.
async function writeNativeSetting(cwd:string,key:NativeSettingKey,value:NativeSettingValue,writer?:NativeSettingWriter,api?:PluginSettingsApi):Promise<void> {
  if(typeof key!=="string"||!Object.prototype.hasOwnProperty.call(SETTINGS_SCHEMA,key))throw new Error(`Unknown native setting: ${String(key)}`);
  const field=SETTINGS_SCHEMA[key];
  if(!nativeSettingValueValid(key,field,value))throw new Error(`Invalid value for native setting ${key}.`);
  if(typeof cwd!=="string"||!cwd)throw new Error("No native project scope.");
  if(writer!==undefined){
    if(typeof writer!=="function")throw new Error("Invalid native settings writer.");
    await writer(PLUGIN_NAME,cwd,key,value);
    return;
  }
  const Manager=api?.PluginManager;
  if(typeof Manager==="function"&&typeof Manager.prototype?.setPluginSetting==="function"){
    await new Manager(cwd).setPluginSetting(PLUGIN_NAME,key,value);
    return;
  }
  await writeThroughNativeCli(cwd,key,value);
}
type UiPreferences = {telemetryInterval:number;statusIndicator:boolean;quietStartup:boolean;promptCache:boolean;uiTelemetry:boolean;adaptiveTelemetry:boolean;pressureThreshold:number}&ResolvedModeSettings;
function effectiveUi(p:NativePreferences):UiPreferences{return {telemetryInterval:typeof p.telemetryInterval==="number"?p.telemetryInterval:8,statusIndicator:p.statusIndicator!==false,quietStartup:p.quietStartup!==false,promptCache:p.promptCache!==false,uiTelemetry:p.telemetry==="ui",adaptiveTelemetry:p.telemetry==="adaptive",pressureThreshold:typeof p.pressureThreshold==="number"?p.pressureThreshold:60,...resolveModeSettings(p)};}
function loadMode(p:NativePreferences,env=process.env.OMP_FREEHAND_DISCOVERABLE):"essential"|"discoverable" {return env==="1"?"discoverable":env==="0"?"essential":p.discovery==="discoverable"?"discoverable":"essential";}
// The selected legacy row is already exact-model matched by the original V36 runtime.
// Native preferences cannot resurrect an unmatched model or create authorization.
function mergePreferences<T extends {version:1;profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;customTools?:string[];promptProjectContext?:boolean;cues?:CueMode;meter?:boolean;contextAccess?:ContextAccess;transcriptScope?:TranscriptScope;compactionMode?:CompactionMode;compactionReserve?:number;reminders?:RemindersMode;ttsr?:TtsrMode;intentTracing?:IntentTracingMode;bashOutput?:BashOutputMode;autoPrune?:AutoPruneMode;meterStyle?:MeterStyle;editTiming?:EditTiming}>(base:T|null|undefined,unmatched:boolean,p:NativePreferences):T|null|undefined {
  if(unmatched)return undefined;
  const overrideKeys=["preset","promptMode","toolProfile","skillMode","memoryMode","telemetry","cues","contextAccess","transcriptScope","compaction","compactionReserve","promptProjectContext","reminders","ttsr","intentTracing","bashOutput","autoPrune","meterStyle","editTiming"] as const;
  const hasOverride=overrideKeys.some(k=>{const v=p[k];return v!==undefined&&v!=="inherit";});
  if(!hasOverride)return base;
  const original=base??({version:1,profile:"context",promptMode:"normal",skillMode:"full",memoryMode:"lean",autoTelemetry:false,effortGrant:null} as T);
  const preset=typeof p.preset==="string"&&Object.prototype.hasOwnProperty.call(PRESETS,p.preset)?PRESETS[p.preset as keyof typeof PRESETS]:null;
  const out:{profile:string;promptMode:string;skillMode:string;memoryMode:string;autoTelemetry:boolean;effortGrant:unknown;[key:string]:unknown}={...original,...preset};
  if(p.promptMode&&p.promptMode!=="inherit")out.promptMode=String(p.promptMode);
  if(p.toolProfile&&p.toolProfile!=="inherit")out.profile=p.toolProfile==="native"?"context":String(p.toolProfile);
  if(p.skillMode&&p.skillMode!=="inherit")out.skillMode=String(p.skillMode);
  if(p.memoryMode&&p.memoryMode!=="inherit")out.memoryMode=String(p.memoryMode);
  if(p.telemetry&&p.telemetry!=="inherit"){
    out.telemetry=p.telemetry;
    out.autoTelemetry=p.telemetry==="auto"||p.telemetry==="meter";
    out.meter=p.telemetry==="meter";
  }
  if(p.cues==="on"||p.cues==="off")out.cues=p.cues;
  if(p.contextAccess==="tool"||p.contextAccess==="file"||p.contextAccess==="both")out.contextAccess=p.contextAccess;
  if(p.transcriptScope==="safe"||p.transcriptScope==="full")out.transcriptScope=p.transcriptScope;
  if(p.compaction==="native"||p.compaction==="last-resort"||p.compaction==="freehand")out.compactionMode=p.compaction;
  if(typeof p.promptProjectContext==="boolean")out.promptProjectContext=p.promptProjectContext;
  if(p.reminders==="native"||p.reminders==="off")out.reminders=p.reminders;
  if(p.ttsr==="native"||p.ttsr==="off")out.ttsr=p.ttsr;
  if(p.intentTracing==="native"||p.intentTracing==="off")out.intentTracing=p.intentTracing;
  if(p.bashOutput==="native"||p.bashOutput==="raw")out.bashOutput=p.bashOutput;
  if(p.autoPrune==="native"||p.autoPrune==="off")out.autoPrune=p.autoPrune;
  if(p.meterStyle==="freehand"||p.meterStyle==="percent")out.meterStyle=p.meterStyle;
  if(p.editTiming==="immediate"||p.editTiming==="cache-aware")out.editTiming=p.editTiming;
  if(p.preset==="off"||p.toolProfile==="off"||base?.profile==="off")out.profile="off";
  if(out.profile==="off")out.effortGrant=null;
  // Never widen a legacy restricted selection from project-influenced settings;
  // widening requires an explicit user slash command. Native settings can narrow.
  if(base?.profile==="custom"||base?.profile==="bash"||base?.profile==="hybrid"){
    if(out.profile!=="off"&&out.profile!==base.profile)out.profile=base.profile;
  }
  return out as T;
}

// ---- compat.ts ----
const DEFAULT_PROFILE_PATH=join(homedir(),".omp","agent","freehand-profile.json");
// `getAgentDir` is OMP's own resolver (pi-utils dirs), passed in by the plugin
// entry through a static import that OMP maps to its live module.
async function resolveProfilePath(getAgentDir?:()=>unknown):Promise<{path:string|null;source:string}> {
  try {
    if(typeof getAgentDir==="function"){
      const dir=getAgentDir();
      if(typeof dir==="string"&&isAbsolute(dir))return {path:join(dir,"freehand-profile.json"),source:"native-agent-dir"};
    }
  } catch {/* resolver unavailable in this host */}
  const profile=(process.env.OMP_PROFILE??process.env.PI_PROFILE??"").trim();
  if((profile&&profile!=="default")||process.argv.some(a=>a==="--profile"||a.startsWith("--profile="))||process.env.PI_CONFIG_DIR||process.env.XDG_DATA_HOME||process.env.XDG_STATE_HOME)return {path:null,source:"native-agent-dir-unavailable-nondefault-scope"};
  const dir=process.env.PI_CODING_AGENT_DIR;
  if(dir)return isAbsolute(dir)?{path:join(dir,"freehand-profile.json"),source:"explicit-agent-dir"}:{path:null,source:"invalid-agent-dir"};
  return {path:DEFAULT_PROFILE_PATH,source:"default-legacy-dir"};
}
function uiAvailable(ctx:any){return ctx?.hasUI===true&&!!ctx.ui;}
function compatibility(pi:any,ctx:any){return {core:typeof pi?.registerTool==="function"&&typeof pi?.getActiveTools==="function"&&typeof pi?.setActiveTools==="function",mainAgent:ctx?.agent?.kind==="main",nativeUI:uiAvailable(ctx),notify:uiAvailable(ctx)&&typeof ctx.ui.notify==="function",waitForIdle:typeof ctx?.waitForIdle==="function",agentViewEvents:typeof pi?.on==="function",select:uiAvailable(ctx)&&typeof ctx.ui.select==="function",status:uiAvailable(ctx)&&typeof ctx.ui.setStatus==="function",widget:uiAvailable(ctx)&&typeof ctx.ui.setWidget==="function",settingsLink:"native-navigation",nativeLedger:typeof ctx?.sessionManager?.getUsageStatistics==="function",contextEstimate:typeof ctx?.getContextUsage==="function",modelQuery:typeof ctx?.models?.list==="function"};}

// ---- perf.ts ----
// Exact bounded single-entry cache: no stale-by-object-identity assumptions.
type PromptCache = {key:{base:string[];skills:string[]|null;mode:string;skillMode:string};value:any};
function promptCacheKey(base:string[],skills:unknown,mode:string,skillMode:string):PromptCache["key"]|null{
  let chars=0; if(base.length>128)return null;
  for(const b of base){if(typeof b!=="string"||(chars+=b.length)>524288)return null;}
  let rows:string[]|null=null;
  if(skillMode==="catalog"&&Array.isArray(skills)){
    if(skills.length>2048)return null;rows=[];
    // Invalid registry rows are ignored by prepareCatalog; ordered valid pairs
    // preserve duplicate and ambiguity semantics. Never retain whole skill objects.
    let total=0;
    for(const s of skills){if(!s||typeof s.name!=="string"||typeof s.description!=="string"||!/^[A-Za-z0-9_.-]+$/.test(s.name))continue;
      if((total+=s.name.length+s.description.length)>262144)return null;rows.push(s.name,s.description);}
  }
  return {base:base.slice(),skills:rows,mode,skillMode};
}
const same=(a:string[]|null,b:string[]|null)=>a===b||!!a&&!!b&&a.length===b.length&&a.every((x,i)=>x===b[i]);
function samePromptKey(a:PromptCache["key"],b:PromptCache["key"]){return a.mode===b.mode&&a.skillMode===b.skillMode&&same(a.base,b.base)&&same(a.skills,b.skills);}
function prepareCached(s:any,base:string[],skills:unknown,compute:()=>any){
  const stats=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
  const key=s.uiPrefs?.promptCache===false?null:promptCacheKey(base,skills,s.promptMode,s.skillMode);
  if(key&&s.promptCache&&samePromptKey(key,s.promptCache.key)){stats.promptHits++;return s.promptCache.value;}
  if(key)stats.promptMisses++;else stats.promptBypasses++;
  const computed=compute();
  // Snapshot arrays returned by transformations (which may alias the host input).
  const value=key?{...computed,prepared:{...computed.prepared,blocks:computed.prepared.blocks.slice()},tactics:{...computed.tactics,blocks:computed.tactics.blocks.slice()}}:computed;
  s.promptCache=key?{key,value}:undefined;return value;
}

// ---- ui.ts ----
const UI_KEY="omp-freehand";
type ModelBindingAction="enable"|"remove"|"none";
type ModelBindingStore={model?:string|null;snapshot?:SavedProfile|null;read:()=>SavedProfile|null;write:(profile:SavedProfile|null)=>void|Promise<void>};
type ModelBindingSummary={current:string|null;bindings:string[];hasCurrent:boolean;global:boolean;count:number};
type ModelBindingResult={changed:boolean;action:ModelBindingAction;model:string|null;bindings:string[];reason?:string};
function modelIdentity(ctx:any):string|null{const provider=ctx?.model?.provider,id=ctx?.model?.id;return typeof provider==="string"&&provider&&typeof id==="string"&&id?`${provider}/${id}`:null;}
function modelBindingSummary(model:string|null,saved:SavedProfile|null):ModelBindingSummary{const bindings=!saved?.onlyModel?[]:[saved.onlyModel,...(saved.modelProfiles??[]).flatMap(row=>row.onlyModel?[row.onlyModel]:[])];return {current:model,bindings,hasCurrent:!!model&&bindings.includes(model),global:!!saved&&!saved.onlyModel,count:bindings.length};}
const safeText=(v:unknown,max=320)=>String(v??"").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,"").slice(0,max);
function notifyUI(ctx:any,message:string,level:"info"|"warning"|"error"="info"):void {
  if(typeof ctx?.ui?.notify!=="function")return;
  try{ctx.ui.notify(message,level);}catch{/* optional UI must not interrupt inference */}
}
function statusLine(s:any,model:string|null){if(s.profile==="off")return "FH: off";const grant=s.effortGrant?.modelKey===model?` ≤${s.effortGrant.ceiling}`:"";return `FH: ${s.promptMode}${grant}${s.editsPaused?" · paused":""}`;}
function updateStatus(ctx:any,s:any,model:string|null){
  if(!uiAvailable(ctx)||typeof ctx.ui.setStatus!=="function")return;
  const next=s.uiPrefs?.statusIndicator===false?undefined:statusLine(s,model);
  if(s.uiStatusKnown&&s.uiStatus===next)return;
  try{ctx.ui.setStatus(UI_KEY,next);s.uiStatus=next;s.uiStatusKnown=true;}catch{/* optional UI must not interrupt inference */}
}
function clearUI(ctx:any,s?:any){
  if(uiAvailable(ctx)){try{ctx.ui.setStatus?.(UI_KEY,undefined);}catch{}try{ctx.ui.setWidget?.(UI_KEY,undefined);}catch{}}
  if(s){s.uiStatusKnown=false;s.lastUiPulse=undefined;}
}
async function updateUiPulse(ctx:any,s:any,makePulse:()=>Promise<string>){
  if(!uiAvailable(ctx)||typeof ctx.ui.setWidget!=="function")return;
  if(!s.uiPrefs?.uiTelemetry||s.profile==="off"){
    if(s.lastUiPulse!==undefined){try{ctx.ui.setWidget(UI_KEY,undefined);}catch{}s.lastUiPulse=undefined;}return;
  }
  const count=s.observedTurns;
  if(s.lastUiPulse!==undefined&&count-s.lastUiPulse<(s.uiPrefs.telemetryInterval??8))return;
  try{const text=await makePulse();ctx.ui.setWidget(UI_KEY,[safeText(text,320)]);s.lastUiPulse=count;}catch{/* UI-only */}
}
async function choose(ctx:any,title:string,options:string[]):Promise<string|undefined>{
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return undefined;
  const value=await ctx.ui.select(title,options);return typeof value==="string"&&options.includes(value)?value:undefined;
}
const NATIVE_SETTING_KEYS=Object.keys(SETTINGS_SCHEMA) as NativeSettingKey[];
const escapeHtml=(value:unknown)=>String(value??"").replace(/[&<>"']/g,ch=>ch==="&"?"&amp;":ch==="<"?"&lt;":ch===">"?"&gt;":ch==='"'?"&quot;":"&#39;");
type NativeChoiceDisplay={readonly name:string;readonly description:string;readonly detail:string};
type NativeSettingDisplay={readonly label:string;readonly help:string;readonly choices?:Readonly<Record<string,NativeChoiceDisplay>>};
type NativeSettingDisplayMap={
  readonly [K in NativeSettingKey]:{readonly label:string;readonly help:string}&(
    (typeof SETTINGS_SCHEMA)[K] extends {readonly type:"enum";readonly values:readonly (infer V)[]}
      ?{readonly choices:Readonly<Record<V&string,NativeChoiceDisplay>>}
      :(typeof SETTINGS_SCHEMA)[K] extends {readonly type:"string"}
        ?{readonly choices?:never}
        :(typeof SETTINGS_SCHEMA)[K] extends {readonly type:"boolean"}
          ?{readonly choices:{readonly "true":NativeChoiceDisplay;readonly "false":NativeChoiceDisplay}}
          :{readonly choices?:never}
  );
};
const NATIVE_SETTING_DISPLAY=SETTING_DOCS satisfies NativeSettingDisplayMap;
function nativeChoiceLabel(key:NativeSettingKey,value:NativeSettingValue,withDescription=true):string{
  const choice=(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices?.[String(value)];
  if(!choice)return typeof value==="boolean"?(value?"On":"Off"):String(value)||"(empty)";
  return withDescription&&choice.description?`${choice.name} — ${choice.description}`:choice.name;
}
// What a new value changes: the choice's detail, or the setting's help for text and numbers.
function nativeChangeDetail(key:NativeSettingKey,value:NativeSettingValue):string{
  const display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay;
  return display.choices?.[String(value)]?.detail??display.help;
}
// Picker rows "value — short description", mapped back to the value.
async function chooseDescribed(ctx:any,title:string,key:NativeSettingKey,values:readonly string[]):Promise<string|undefined>{
  const choices=(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).choices;
  const rows=values.map(value=>({value,label:choices?.[value]?.description?`${value} — ${choices[value].description}`:value}));
  const picked=await choose(ctx,title,rows.map(row=>row.label));
  return rows.find(row=>row.label===picked)?.value;
}
function effectiveNativeSettings(preferences:NativePreferences):Record<NativeSettingKey,NativeSettingValue>{
  const validated=validateNativePreferences(preferences??{}).preferences;
  const values={} as Record<NativeSettingKey,NativeSettingValue>;
  for(const key of NATIVE_SETTING_KEYS)values[key]=validated[key]??SETTINGS_SCHEMA[key].default;
  return values;
}
function defaultBindingProfile():SavedProfile{
  const p=PRESETS.freehand,mode=resolveModeSettings({},p as ModeSettingsBase);
  return {version:1,profile:p.profile,promptMode:p.promptMode,skillMode:p.skillMode,memoryMode:p.memoryMode,autoTelemetry:p.autoTelemetry,effortGrant:null,...mode};
}
function modelBindingSection(model:string|null,saved:SavedProfile|null):string{
  const summary=modelBindingSummary(model,saved);
  const current=summary.current?`<code>${escapeHtml(summary.current)}</code>`:"<em>unknown</em>";
  const list=summary.bindings.length?summary.bindings.map(id=>`<code>${escapeHtml(id)}</code>`).join(", "):"none";
  const options=`<option value="none" selected>No model binding change</option><option value="enable"${summary.current?"":" disabled"}>Enable Freehand for current model</option><option value="remove"${summary.hasCurrent?"":" disabled"}>Remove binding for current model</option>`;
  return `<fieldset><legend>Model binding</legend><p><strong>Current model:</strong> ${current}</p><p><strong>Saved exact-model bindings:</strong> ${list}</p><p><label for="omp-freehand-modelBinding">Model binding</label><select name="modelBinding" id="omp-freehand-modelBinding">${options}</select><small>Enable saves the current Freehand settings for this exact model; other models keep stock OMP.</small></p></fieldset>`;
}
async function applyModelBinding(action:ModelBindingAction,io:ModelBindingStore):Promise<ModelBindingResult>{
  const model=io.model??null;
  let saved:SavedProfile|null;
  try{saved=io.read();}catch(e){return {changed:false,action,model,bindings:[],reason:String(e)};}
  const summary=modelBindingSummary(model,saved);
  if(action==="none")return {changed:false,action,model,bindings:summary.bindings};
  if(!model)return {changed:false,action,model,bindings:summary.bindings,reason:"Current model identity unavailable."};
  if(action==="enable"){
    const rows=saved?.onlyModel?[saved,...(saved.modelProfiles??[])]:[];
    const others=rows.filter(row=>row.onlyModel&&row.onlyModel!==model).map(({modelProfiles:_modelProfiles,...row})=>row);
    if(others.length>=16)return {changed:false,action,model,bindings:summary.bindings,reason:"Maximum 16 model bindings; remove one first."};
    const base=io.snapshot??(saved&&!saved.onlyModel?saved:defaultBindingProfile());
    const {onlyModel:_onlyModel,modelProfiles:_modelProfiles,...rest}=base;
    const next:SavedProfile={...rest,version:1,onlyModel:model,...(others.length?{modelProfiles:others}:{})};
    try{await io.write(next);}catch(e){return {changed:false,action,model,bindings:summary.bindings,reason:String(e)};}
    return {changed:true,action,model,bindings:modelBindingSummary(model,next).bindings};
  }
  if(!saved?.onlyModel)return {changed:false,action,model,bindings:summary.bindings,reason:"No saved exact-model binding to remove."};
  const rows=[saved,...(saved.modelProfiles??[])];
  const rest=rows.filter(row=>row.onlyModel!==model).map(({modelProfiles:_modelProfiles,...row})=>row);
  if(rest.length===rows.length)return {changed:false,action,model,bindings:summary.bindings,reason:`No saved binding for ${model}.`};
  const next:SavedProfile|null=rest.length?{...rest[0],modelProfiles:rest.slice(1).length?rest.slice(1):undefined}:null;
  try{await io.write(next);}catch(e){return {changed:false,action,model,bindings:summary.bindings,reason:String(e)};}
  return {changed:true,action,model,bindings:next?modelBindingSummary(model,next).bindings:[]};
}
async function editModelBinding(ctx:any,io:ModelBindingStore,action?:ModelBindingAction):Promise<ModelBindingResult>{
  const model=io.model??modelIdentity(ctx);
  let saved:SavedProfile|null;
  try{saved=io.read();}catch(e){return {changed:false,action:action??"none",model,bindings:[],reason:String(e)};}
  const summary=modelBindingSummary(model,saved);
  let chosen=action;
  if(!chosen){
    const choices=["Cancel"];
    if(!summary.hasCurrent)choices.unshift("Enable Freehand for current model");
    if(summary.hasCurrent)choices.unshift("Remove binding for current model");
    const picked=await choose(ctx,`Freehand model · ${model??"unknown"}`,choices);
    if(picked==="Enable Freehand for current model")chosen="enable";
    if(picked==="Remove binding for current model")chosen="remove";
  }
  if(!chosen||chosen==="none")return {changed:false,action:"none",model,bindings:summary.bindings};
  if(!model)return {changed:false,action:chosen,model,bindings:summary.bindings,reason:"Current model identity unavailable."};
  if(!await confirmUI(ctx,chosen==="enable"?"Enable Freehand for current model":"Remove model binding",`${chosen==="enable"?"Save current Freehand settings as an exact-model binding for":"Remove the exact-model binding for"} ${model}? Other models stay stock OMP.`))return {changed:false,action:chosen,model,bindings:summary.bindings,reason:"Cancelled"};
  const result=await applyModelBinding(chosen,{...io,model});
  notifyUI(ctx,result.changed?`Freehand model binding ${chosen==="enable"?"saved":"removed"} for ${model}.`:`Freehand model binding unchanged: ${result.reason??"no change"}`,result.changed?"info":"warning");
  return result;
}
function nativeSettingsForm(values:Record<NativeSettingKey,NativeSettingValue>,models?:{model:string|null;saved:SavedProfile|null}):string{
  const rows=NATIVE_SETTING_KEYS.map(key=>{
    const field=SETTINGS_SCHEMA[key],display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,id=`omp-freehand-${key}`,current=values[key]??SETTINGS_SCHEMA[key].default;
    const label=`<label for="${id}">${escapeHtml(display.label)}</label>`;
    // The setting's purpose, then what each choice changes.
    const choices=display.choices?`<ul>${Object.values(display.choices).map(choice=>`<li><strong>${escapeHtml(choice.name)}</strong>: ${escapeHtml(choice.detail)}</li>`).join("")}</ul>`:"";
    const help=`<small>${escapeHtml(display.help)}</small>${choices}`;
    if(field.type==="enum"){
      const options=field.values.map(value=>`<option value="${escapeHtml(value)}"${value===current?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value))}</option>`).join("");
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if(field.type==="boolean"){
      const selected=current===true?"true":"false";
      const options=["true","false"].map(value=>`<option value="${value}"${value===selected?" selected":""}>${escapeHtml(nativeChoiceLabel(key,value==="true"))}</option>`).join("");
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<select name="${escapeHtml(key)}" id="${id}">${options}</select></p>${help}</fieldset>`;
    }
    if(field.type==="string"){
      return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<input type="text" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" spellcheck="false"${key==="agents"?" required":""}></p>${help}</fieldset>`;
    }
    return `<fieldset><legend>${escapeHtml(display.label)}</legend><p>${label}<input type="number" name="${escapeHtml(key)}" id="${id}" value="${escapeHtml(current)}" min="${field.min}" max="${field.max}" step="${field.step}" required></p>${help}</fieldset>`;
  });
  const modelSection=models?modelBindingSection(models.model,models.saved):"";
  return `<form><h2>Freehand plugin settings</h2><p>Each setting lists what every choice changes. Inherit uses the preset or your saved profile. Settings saved here apply to new sessions and to this one after reload; /freehand configure changes only this session. Submit to review your changes before saving.</p>${rows.join("")}${modelSection}</form>`;
}
type NativeSettingChange={key:NativeSettingKey;value:NativeSettingValue};
function formatNativeSettingsReview(preferences:NativePreferences,changes:readonly NativeSettingChange[]):string{
  const current=effectiveNativeSettings(preferences);
  return changes.map(({key,value})=>`${(NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay).label}: ${nativeChoiceLabel(key,current[key],false)} → ${nativeChoiceLabel(key,value,false)}\n  ${nativeChangeDetail(key,value)}`).join("\n");
}
async function editNativeSettings(ctx:any,preferences:NativePreferences,models?:ModelBindingStore):Promise<NativeSettingChange[]>{
  if(typeof ctx?.ui?.formDialog!=="function"){
    const change=await chooseNativeSetting(ctx,preferences);
    return change?[change]:[];
  }
  const current=effectiveNativeSettings(preferences);
  let saved:SavedProfile|null=null;
  if(models){try{saved=models.saved??models.read();}catch{/* the form stays usable without a readable profile */}}
  const result=await ctx.ui.formDialog(nativeSettingsForm(current,models?{model:models.model??modelIdentity(ctx),saved}:undefined));
  if(!result||result.timedOut)return [];
  const data=result.data;
  if(!data||typeof data!=="object"||Array.isArray(data))return [];
  const submitted:Record<string,unknown>={};
  for(const key of NATIVE_SETTING_KEYS){
    if(!Object.prototype.hasOwnProperty.call(data,key))continue;
    const field=SETTINGS_SCHEMA[key],raw=(data as Record<string,unknown>)[key];
    if(raw===undefined)continue;
    if(field.type==="enum")submitted[key]=raw;
    else if(field.type==="boolean")submitted[key]=raw==="true"?true:raw==="false"?false:undefined;
    else if(field.type==="string")submitted[key]=typeof raw==="string"?raw.trim():undefined;
    else submitted[key]=typeof raw==="number"?raw:undefined;
  }
  const validated=validateNativePreferences(submitted);
  if(validated.status!=="native"||validated.ignored.length){notifyUI(ctx,"Invalid Freehand plugin settings submission; no changes saved.","warning");return [];}
  const changes:NativeSettingChange[]=[];
  for(const key of NATIVE_SETTING_KEYS){
    const value=validated.preferences[key];
    if(value!==undefined&&value!==current[key])changes.push({key,value});
  }
  const action=(data as Record<string,unknown>).modelBinding;
  if(models&&(action==="enable"||action==="remove")){
    const applied=await applyModelBinding(action,{...models,model:models.model??modelIdentity(ctx)});
    notifyUI(ctx,applied.changed?`Freehand model binding ${action==="enable"?"saved":"removed"} for ${applied.model}.`:`Freehand model binding unchanged: ${applied.reason??"no change"}`,applied.changed?"info":"warning");
  }
  return changes;
}
async function chooseNativeSetting(ctx:any,preferences:NativePreferences):Promise<{key:NativeSettingKey;value:NativeSettingValue}|undefined>{
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return undefined;
  const prefs=preferences??{};
  const rows=NATIVE_SETTING_KEYS.map(key=>{
    const field=SETTINGS_SCHEMA[key],value=prefs[key]??field.default;
    return {key,label:`${key} · ${value}`};
  });
  const selected=await choose(ctx,"Freehand plugin settings",rows.map(row=>row.label));
  const row=selected===undefined?undefined:rows.find(item=>item.label===selected);
  if(!row)return undefined;
  const key=row.key,field=SETTINGS_SCHEMA[key],current=prefs[key]??field.default;
  const display=NATIVE_SETTING_DISPLAY[key] as NativeSettingDisplay,title=`Freehand · ${display.label} — ${display.help}`;
  if(field.type==="enum"){
    const value=await chooseDescribed(ctx,title,key,field.values);
    return value===undefined||value===current?undefined:{key,value};
  }
  if(field.type==="boolean"){
    const pick=await chooseDescribed(ctx,title,key,["true","false"]);
    if(pick===undefined)return undefined;
    const value=pick==="true";
    return value===current?undefined:{key,value};
  }
  if(field.type==="string"){
    if(typeof ctx.ui.input!=="function"){notifyUI(ctx,"Native text input unavailable; setting unchanged.","warning");return undefined;}
    const raw=await ctx.ui.input(title,String(current));
    if(raw===null||raw===undefined)return undefined;
    const text=String(raw).trim();
    const error=nativeTextError(key,text);
    if(error){notifyUI(ctx,`${key}: ${error} Setting unchanged.`,"warning");return undefined;}
    return text===current?undefined:{key,value:text};
  }
  if(typeof ctx.ui.input!=="function"){notifyUI(ctx,"Native text input unavailable; setting unchanged.","warning");return undefined;}
  const raw=await ctx.ui.input(title,String(current));
  if(raw===null||raw===undefined)return undefined;
  const text=String(raw).trim();
  if(!text)return undefined;
  const value=Number(text);
  if(!Number.isInteger(value)||value<field.min||value>field.max){notifyUI(ctx,`${key} must be an integer between ${field.min} and ${field.max}. Setting unchanged.`,"warning");return undefined;}
  return value===current?undefined:{key,value};
}
async function confirmUI(ctx:any,title:string,message:string):Promise<boolean>{return uiAvailable(ctx)&&typeof ctx.ui.confirm==="function"&&await ctx.ui.confirm(title,message)===true;}
async function controlCenter(ctx:any,run:(cmd:string)=>Promise<unknown>,s:any){
  if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return run("status");
  const map:Record<string,string>={"Status / diagnostics":"status","Edit saved plugin settings":"settings","Change session preset":"preset","Configure session":"configure","Resource pulse":"pulse","Usage & perf telemetry":"perf","Detailed native usage":"resources","Linked journal accounting":"resources tree","Context explorer":"explore","Save exact model preferences (legacy)":"profile save model","Reload saved/native preferences":"settings reload","Disable for this session":"off"};
  const selection=await choose(ctx,`Freehand V40 · ${safeText(s.profile)} / ${safeText(s.promptMode)}`,Object.keys(map));
  if(!selection)return;
  if(selection.startsWith("Save")&&!await confirmUI(ctx,"Save preferences","Persist current preferences and any existing exact-model effort grant in the scoped legacy profile? Native plugin fields remain authoritative on restart."))return;
  if(selection.startsWith("Disable")&&!await confirmUI(ctx,"Disable Freehand","Restore native selection and bypass overlays for this session? Originals and saved edits remain."))return;
  return run(map[selection]);
}

// ---- common.ts ----


// Freehand V40: derived from the verified V36 source. OMP retains native authority.
// No global settings, provider permissions, or compaction policy are changed.
const TOOL = "freehand_context";
// Explicit startup opt-in only. Native OMP controls how discoverable tools are
// surfaced (direct schema, mounted command, etc.); selection is unchanged.

const ENTRY = "local.omp-freehand.context-edit.v1"; // compatible with v1 edits
const KEEP = new Set(["bash", "task", "wait", "yield", "write", "out", "read", "grep", "context_notes", "new_context", "checkpoint", "rewind"]);
// Preserve only native memory tools that were already in the session selection.
// This is exposure, not permission, backend configuration, or a memory policy.
const MEMORY_TOOLS = new Set(["recall", "retain", "reflect", "memory_edit", "learn", "manage_skill"]);
type MemoryMode = "lean" | "native";
type Profile = "off" | "context" | "hybrid" | "bash" | "custom";
const isRestricted = (profile:Profile) => profile === "hybrid" || profile === "bash" || profile === "custom";
function validateCustomTools(value:unknown):string[] {
  if(!Array.isArray(value) || !value.length || value.length>64 || value.some(t=>typeof t!=="string"||!t.length||t.length>160||/[\s,\x00-\x1f]/.test(t)||t===TOOL)) throw new Error("Custom tools must be 1–64 exact native tool names (no wildcards, whitespace or Freehand tool name).");
  if(value.some(t=>/[?*]/.test(t)))throw new Error("Wildcards are not supported; choose exact native tool names.");
  return [...new Set(value as string[])];
}
type Edit = { id: string; replacement: string | null };
type Result = { role: "toolResult"; toolCallId: string; toolName: string; content: unknown[]; details?:unknown };
type Sample = { quality: "reported" | "partial" | "zero-or-unreported" | "missing"; turn: number; at: number; provider: string | null; model: string | null; usage: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; reportedCostUSD: number | null } | null };
type SkillRow = {name:string; description:string};
type PromptMode = "normal" | "minimal" | "freehand" | "descriptive" | "raw";
type PromptReport = {tactics?:TacticsReport;mode:"full"|"catalog"; status:string; skills:number; originalChars:number; preparedChars:number; savedChars:number; diagnostics?:{registrySize:number;xmlOpen:number;xmlClose:number;markdownAnchors:number;matchedRows:number;format:string}};
const BATCH_ENTRY = "local.omp-freehand.context-batch.v1";
const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
const MAX_TRANSCRIPT_ROWS = 25;
type TranscriptRow = {id:string; tool:string; rawHash:string; visibleHash:string; text:string|null};
type TranscriptWorkspace = {dir:string; path:string; revision:string; rows:Map<string,{tool:string; rawHash:string; visibleHash:string}>};
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
type Effort = typeof EFFORTS[number];
type EffortGrant = {modelKey:string; ceiling:Effort};
const isEffort = (value:unknown): value is Effort => typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
const modelKey = (ctx:any):string|null => typeof ctx.model?.provider === "string" && typeof ctx.model?.id === "string" ? `${ctx.model.provider}/${ctx.model.id}` : null;
function effortChoices(ctx:any):Effort[] {
  const advertised=ctx.model?.thinking?.efforts;
  return Array.isArray(advertised) ? EFFORTS.filter(e=>advertised.includes(e)) : [];
}
type ContextLayout = {messageCount:number; positions:Map<string,number[]>};
type AssistantRow = {id:string; fingerprint:string; activeFingerprint?:string; text:string; index:number; blockIndex:number};
type DynamicGrant = {model:string; names:string[]; added:Set<string>; revoked?:boolean};
type InterventionEvent = "ttsr_triggered" | "todo_reminder" | "auto_compaction_start" | "auto_retry_start";
type State = {preset?:string;presetSource?:string;profileLocation?:{path:string|null;source:string};nativeSettings?:SettingsSnapshot;uiPrefs?:UiPreferences;uiStatusKnown?:boolean;uiStatus?:string;lastUiPulse?:number;coldCachePending?:boolean;cleanupOpportunityOpen?:boolean;lastAlertKey?:string;editedIds?:Set<string>;promptCache?:PromptCache;perf?:{promptHits:number;promptMisses:number;promptBypasses:number;contextScans:number;contextMessages:number;branchEntries:number;actions?:Record<string,number>;lastAction?:string;lastActionTurn?:number;missedOpportunities?:number;peakReclaimableChars?:number;peakContextPercent?:number};interventionCounts?:Partial<Record<InterventionEvent,number>>;dynamicGrant?:DynamicGrant; dynamicBusy?:boolean;assistantGrant?:string; assistantRows?:AssistantRow[]; assistantReplay?:unknown; assistantDiagnostics?:Record<string,number>; assistantApplied?:number; assistantRecovery?:string; editsPaused?:boolean; ambiguousIds?:Set<string>; layout?:ContextLayout;lastModel?:string|null; savedScope?:SavedProfile; customTools?:string[];memoryMode:MemoryMode; effortGrant?:EffortGrant; promptMode:PromptMode;transcript?:TranscriptWorkspace; transcriptBusy?:boolean;skillMode:"full"|"catalog"|"off"; catalog:SkillRow[]; promptReport?:PromptReport;  profile: Profile; original: string[]; active: Result[]; started: number; samples: Sample[]; observedTurns: number; autoTelemetry: boolean; telemetryPrepared: number; lastFooter?: {turnCount: number; text: string}; cues?:CueMode; meter?:boolean; meterStyle?:MeterStyle; editTiming?:EditTiming; contextAccess?:ContextAccess; transcriptScope?:TranscriptScope; compactionMode?:CompactionMode; compactionReserve?:number; promptProjectContext?:boolean; reminders?:RemindersMode; ttsr?:TtsrMode; intentTracing?:IntentTracingMode; bashOutput?:BashOutputMode; autoPrune?:AutoPruneMode; nativeStatus?:{available:boolean;reason?:string;applied:string[];cleared:string[];compaction?:{mode:"last-resort"|"freehand";window:number|null;thresholdTokens:number|null;fallback:boolean;note?:string}}; promptTemplate?:{pattern:string;path:string}|null; promptTemplateReason?:string; };
// Explicit user-saved preferences only. Never save history, credentials,
// context text, or usage. No changes to the OMP configuration file.

type SavedProfile = {version:1;profile:Profile;memoryMode:MemoryMode;promptMode:PromptMode;skillMode:"full"|"catalog"|"off";autoTelemetry:boolean;effortGrant:EffortGrant|null; onlyModel?:string; customTools?:string[]; modelProfiles?:SavedProfile[]; cues?:CueMode; meter?:boolean; meterStyle?:MeterStyle; editTiming?:EditTiming; contextAccess?:ContextAccess; transcriptScope?:TranscriptScope; compactionMode?:CompactionMode; compactionReserve?:number; promptProjectContext?:boolean; reminders?:RemindersMode; ttsr?:TtsrMode; intentTracing?:IntentTracingMode; bashOutput?:BashOutputMode; autoPrune?:AutoPruneMode};
function validateProfile(value:unknown, nested=false):SavedProfile {
  const p=value as Partial<SavedProfile>|null;
  if(!p||p.version!==1||!(["off","context","hybrid","bash","custom"] as unknown[]).includes(p.profile)||
    !(["lean","native"] as unknown[]).includes(p.memoryMode)||!(["normal","minimal","freehand","descriptive","raw"] as unknown[]).includes(p.promptMode)||
    !(["full","catalog","off"] as unknown[]).includes(p.skillMode)||typeof p.autoTelemetry!=="boolean") throw new Error("Invalid or unsupported Freehand profile format");
  if(p.cues!==undefined&&p.cues!=="on"&&p.cues!=="off")throw new Error("Invalid saved cue mode");
  if(p.meter!==undefined&&typeof p.meter!=="boolean")throw new Error("Invalid saved meter flag");
  if(p.contextAccess!==undefined&&!(["tool","file","both"] as unknown[]).includes(p.contextAccess))throw new Error("Invalid saved context access");
  if(p.compactionMode!==undefined&&!(["native","last-resort","freehand"] as unknown[]).includes(p.compactionMode))throw new Error("Invalid saved compaction mode");
  if(p.compactionReserve!==undefined&&(typeof p.compactionReserve!=="number"||!Number.isInteger(p.compactionReserve)||p.compactionReserve<50||p.compactionReserve>99))throw new Error("Invalid saved compaction reserve");
  if(p.promptProjectContext!==undefined&&typeof p.promptProjectContext!=="boolean")throw new Error("Invalid saved project-context flag");
  if(p.reminders!==undefined&&p.reminders!=="native"&&p.reminders!=="off")throw new Error("Invalid saved reminders mode");
  if(p.ttsr!==undefined&&p.ttsr!=="native"&&p.ttsr!=="off")throw new Error("Invalid saved TTSR mode");
  if(p.intentTracing!==undefined&&p.intentTracing!=="native"&&p.intentTracing!=="off")throw new Error("Invalid saved intent-tracing mode");
  if(p.bashOutput!==undefined&&p.bashOutput!=="native"&&p.bashOutput!=="raw")throw new Error("Invalid saved bash-output mode");
  if(p.autoPrune!==undefined&&p.autoPrune!=="native"&&p.autoPrune!=="off")throw new Error("Invalid saved auto-prune mode");
  if(p.meterStyle!==undefined&&p.meterStyle!=="freehand"&&p.meterStyle!=="percent")throw new Error("Invalid saved meter style");
  if(p.editTiming!==undefined&&p.editTiming!=="immediate"&&p.editTiming!=="cache-aware")throw new Error("Invalid saved edit timing");
  const grant=p.effortGrant;
  if(grant!==null && (!grant||typeof grant.modelKey!=="string"||!grant.modelKey.includes("/")||grant.modelKey.length>300||!isEffort(grant.ceiling))) throw new Error("Invalid saved effort permission");
  if(p.onlyModel!==undefined && (typeof p.onlyModel!=="string"||!p.onlyModel.includes("/")||p.onlyModel.length>300||!p.onlyModel.trim())) throw new Error("Invalid saved model scope");
  const customTools=p.customTools===undefined?undefined:validateCustomTools(p.customTools);
  if(p.profile==="custom"&&!customTools)throw new Error("Custom toolset missing exact tool names");
  let modelProfiles:SavedProfile[]|undefined;
  if(p.modelProfiles!==undefined) {
    if(nested||!p.onlyModel||!Array.isArray(p.modelProfiles)||p.modelProfiles.length>15) throw new Error("Invalid model profile collection");
    modelProfiles=p.modelProfiles.map(row=>validateProfile(row,true));
    const keys=[p.onlyModel,...modelProfiles.map(row=>row.onlyModel)];
    if(keys.some(key=>!key)||new Set(keys).size!==keys.length) throw new Error("Model profiles require unique exact model IDs");
  }
  return {version:1,profile:p.profile!,memoryMode:p.memoryMode!,promptMode:p.promptMode!,skillMode:p.skillMode!,autoTelemetry:p.autoTelemetry,effortGrant:grant===null||p.profile==="off"?null:{modelKey:grant!.modelKey,ceiling:grant!.ceiling},...(p.onlyModel!==undefined?{onlyModel:p.onlyModel}:{}),...(customTools?{customTools}:{}),...(modelProfiles?.length?{modelProfiles}:{}),...(p.cues!==undefined?{cues:p.cues}:{}),...(p.meter!==undefined?{meter:p.meter}:{}),...(p.meterStyle!==undefined?{meterStyle:p.meterStyle}:{}),...(p.editTiming!==undefined?{editTiming:p.editTiming}:{}),...(p.contextAccess!==undefined?{contextAccess:p.contextAccess}:{}),...(p.transcriptScope!==undefined?{transcriptScope:p.transcriptScope}:{}),...(p.compactionMode!==undefined?{compactionMode:p.compactionMode}:{}),...(p.compactionReserve!==undefined?{compactionReserve:p.compactionReserve}:{}),...(p.promptProjectContext!==undefined?{promptProjectContext:p.promptProjectContext}:{}),...(p.reminders!==undefined?{reminders:p.reminders}:{}),...(p.ttsr!==undefined?{ttsr:p.ttsr}:{}),...(p.intentTracing!==undefined?{intentTracing:p.intentTracing}:{}),...(p.bashOutput!==undefined?{bashOutput:p.bashOutput}:{}),...(p.autoPrune!==undefined?{autoPrune:p.autoPrune}:{})};
}
function readProfile(profilePath:string|null=DEFAULT_PROFILE_PATH):SavedProfile|null {
  if(!profilePath)return null;
  let stat;
  try {stat=lstatSync(profilePath);} catch(e:any) {if(e?.code==="ENOENT")return null;throw e;}
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536) throw new Error("Expected a regular Freehand profile file under 64 KiB");
  const raw=readFileSync(profilePath,"utf8");
  if(Buffer.byteLength(raw,"utf8")>65536) throw new Error("Freehand profile too large");
  return validateProfile(JSON.parse(raw.replace(/^\uFEFF/,"")));
}
function saveProfile(p:SavedProfile,profilePath:string|null=DEFAULT_PROFILE_PATH) {
  if(!profilePath)throw new Error("Scoped native agent directory unavailable; refusing to write a different profile.");
  const checked=validateProfile(p);
  const payload=JSON.stringify(checked,null,2)+"\n";
  if(Buffer.byteLength(payload,"utf8")>65536) throw new Error("Freehand profile too large");
  const dir=dirname(profilePath);
  mkdirSync(dir,{recursive:true});
  const temp=join(dir,`.freehand-profile-${randomUUID()}.tmp`);
  try {writeFileSync(temp,payload,{encoding:"utf8",mode:0o600,flag:"wx"});renameSync(temp,profilePath);}
  finally {try{unlinkSync(temp);}catch(e:any){if(e?.code!=="ENOENT")throw e;}}
}
const finite = (n: unknown): number | null => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
function normalizeUsage(u: Record<string, any> | undefined): Pick<Sample, "quality" | "usage"> {
  if (!u) return {quality:"missing", usage:null};
  const usage = {input:finite(u.input),output:finite(u.output),cacheRead:finite(u.cacheRead),cacheWrite:finite(u.cacheWrite),reportedCostUSD:finite(u.cost?.total)};
  const tokenFields = [usage.input,usage.output,usage.cacheRead,usage.cacheWrite];
  if (tokenFields.every(v=>v===null)) return {quality:"missing",usage};
  if (tokenFields.every(v=>v===null || v===0) && (usage.reportedCostUSD===null || usage.reportedCostUSD===0)) {
    // A zero-filled provider response is not evidence of free inference.
    return {quality:"zero-or-unreported",usage:{input:null,output:null,cacheRead:null,cacheWrite:null,reportedCostUSD:null}};
  }
  return {quality:Object.values(usage).some(v=>v===null)?"partial":"reported",usage};
}
function sampleTurn(event: {turnIndex: number; message: unknown}): Sample {
  const m = event.message as {role?: string; provider?: string; model?: string; usage?: Record<string, any>} | undefined;
  return {turn:event.turnIndex, at:Date.now(), provider:typeof m?.provider === "string"?m.provider:null, model:typeof m?.model === "string"?m.model:null,
    ...normalizeUsage(m?.role === "assistant" ? m.usage : undefined)};
}
function liveReport(s: State) {
  return {observedTurnsSinceReset:s.observedTurns, latest:s.samples.at(-1)??null, recent:s.samples.slice(-8),
    telemetry:{mode:s.uiPrefs?.uiTelemetry?"ui":s.autoTelemetry?"auto":"manual", interval:s.uiPrefs?.telemetryInterval??8,preparedBatches:s.telemetryPrepared, delivery:"Auto: compact pulse via passive tool_result additionalContext at configured observed-turn cadence; prepared does not prove provider receipt or eviction. UI mode emits no model context."},
    scope:"Completed turn_end events since load/reset; not a billing ledger. Zero-filled or missing usage is unknown, not zero cost. Do not add these to recorded branch totals. Current in-flight turn is excluded."};
}
async function breakdown(ctx: any) {
  if (typeof ctx.getContextBreakdown !== "function") return {unavailable:"Host does not expose getContextBreakdown"};
  try {
    const b = await ctx.getContextBreakdown();
    if (!b) return {unavailable:"No active session estimate"};
    return {categories:b.categories, usedTokens:b.usedTokens, freeTokens:b.freeTokens, contextWindow:b.contextWindow, autoCompactBufferTokens:b.autoCompactBufferTokens, thresholdTokens:b.thresholdTokens, scope:"Host estimate; may not reflect post-transform wire payload."};
  } catch (e) { return {unavailable:String(e)}; }
}


// ---- context.ts ----


function isResult(m: unknown): m is Result {
  if (!m || typeof m !== "object") return false;
  const r = m as Partial<Result>;
  return r.role === "toolResult" && typeof r.toolCallId === "string" && Array.isArray(r.content);
}
function textOf(m: Result): string {
  return m.content.map(b => {
    const v = b as {type?: string; text?: string} | null;
    return v?.type === "text" ? v.text ?? "" : `[${v?.type ?? "non-text"} block]`;
  }).join("\n");
}
// Literal, bounded lookup of already accessible recorded text. No additional
// files, commands, or model requests. Offset counts matching lines in search mode.
function searchRecordedText(full:string, queryRaw:string, offset:number) {
  const query=queryRaw.trim();
  if(!query || query.length>200 || /[\r\n]/.test(query)) {
    return {status:"invalid-query",reason:"Use a nonempty single-line literal query of up to 200 characters."};
  }
  const pattern=new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"i");
  const results:{line:number; text:string; startChar:number; endChar:number; lineChars:number}[]=[];
  const pageSize=12, maxExcerpt=600;
  let total=0;
  const lines=full.split(/\r\n|\n|\r/);
  for(let i=0;i<lines.length;i++) {
    const line=lines[i], match=pattern.exec(line);
    if(!match) continue;
    const index=total++;
    if(index<offset||results.length>=pageSize) continue;
    const startChar=Math.max(0,Math.min(match.index-150,line.length-maxExcerpt));
    const endChar=Math.min(line.length,startChar+maxExcerpt);
    results.push({line:i+1,text:line.slice(startChar,endChar),startChar,endChar,lineChars:line.length});
  }
  return {status:"searched",query,totalMatches:total,offset,pageSize,returned:results.length,
    nextOffset:offset+results.length<total?offset+results.length:null,results,
    scope:"Literal case-insensitive search of recorded tool result text, not pre-shaping raw output. Line numbers are result-relative; excerpt character ranges are zero-based and end-exclusive. Offset counts matching lines. Omit query for normal character-paged recall."};
}
function textOnly(m: Result): boolean {
  return m.content.length > 0 && m.content.every(b => !!b && (b as {type?:string}).type === "text");
}
function applyRecordedEdit(edits:Map<string,string>,e:any){
  if(e.type!=="custom")return;
  const records=e.customType===ENTRY?[e.data]:e.customType===BATCH_ENTRY&&Array.isArray(e.data?.edits)?e.data.edits:[];
  for(const value of records){const d=value as Edit|undefined;if(!d||typeof d.id!=="string")continue;if(typeof d.replacement==="string")edits.set(d.id,d.replacement);else if(d.replacement===null)edits.delete(d.id);}
}
function readEdits(branch:readonly any[]):Map<string,string>{const edits=new Map<string,string>();for(const e of branch)applyRecordedEdit(edits,e);return edits;}
function scanContextBranch(branch:readonly any[],activeIds:ReadonlyMap<string,number[]>,includeEdits:boolean){
  const edits=new Map<string,string>(),seen=new Set<string>(),ambiguous=new Set<string>();
  // Keep complete duplicate-ID detection, including archived entries. One pass; no journal cache.
  for(const e of branch){if(e.type==="message"&&isResult(e.message)){const id=e.message.toolCallId;if(seen.has(id))ambiguous.add(id);else seen.add(id);}else if(includeEdits&&e.type==="custom")applyRecordedEdit(edits,e);}
  for(const [id,positions] of activeIds)if(positions.length>1)ambiguous.add(id);
  return {edits,ambiguous};
}
// Explicit export/apply, not a raw session file rewrite. No paths supplied by the model.
const digest = (v:string) => createHash("sha256").update(v,"utf8").digest("hex");
const markerFor = (id:string) => `[FH ${id}; recall]`;
// A single block identity binds the exact recorded message and block index.
// All API names are eligible to opt in; unknown provider-owned payloads fail closed.
const ASSISTANT_ID = /^assistant:[A-Za-z0-9_-]{1,128}:[a-f0-9]{64}$/;
const assistantIdentity = (ctx:any):string|null => modelKey(ctx)&&typeof ctx.model?.api==="string"&&ctx.model.api.trim()?JSON.stringify([modelKey(ctx),ctx.model.api]):null;
const plainAssistantText = (b:any):boolean => !!b&&b.type==="text"&&typeof b.text==="string"&&!!b.text.trim()&&b.text.length<=262144&&Reflect.ownKeys(b).every(k=>k==="type"||k==="text"||b[k]===undefined);
function assistantBlocks(m:any):{fingerprint:string;text:string;blockIndex:number}[] {
  if(!m||m.role!=="assistant"||!(m.stopReason==="stop"||m.stopReason==="toolUse")||
    typeof m.api!=="string"||!m.api.trim()||typeof m.provider!=="string"||typeof m.model!=="string"||!Number.isFinite(m.timestamp)||
    m.fallbackCreditHandle!=null||m.retryRecovery!=null||m.errorMessage!=null||!Array.isArray(m.content)||!m.content.length) return [];
  const payload=m.providerPayload;
  // ACP stores a digest-checked checkpoint; keep it unchanged so the native
  // reconciler can reject stale checkpoints and choose a valid prefix or replay.
  if(payload!=null&&!(m.api==="antigravity-acp"&&payload.type==="antigravityCli"&&typeof payload.digest==="string"&&typeof payload.conversationId==="string"))return [];
  if(m.content.some((b:any)=>!b||!["text","thinking","redactedThinking","toolCall","image"].includes(b.type)))return [];
  const candidates=m.content.flatMap((b:any,i:number)=>plainAssistantText(b)?[{text:b.text as string,blockIndex:i}]:[]);
  if(!candidates.length)return [];
  try{
    // Keep v24 IDs for its original eligible singleton replies. For all other
    // cases bind to complete content, not just the editable text.
    if(m.stopReason==="stop"&&m.content.length===1&&payload==null&&["anthropic-messages","openai-completions"].includes(m.api))
      return candidates.map((c:any)=>({...c,fingerprint:digest(JSON.stringify([m.api,m.provider,m.model,m.timestamp,c.text]))}));
    const whole=digest(JSON.stringify([m.api,m.provider,m.model,m.timestamp,m.stopReason,m.content,payload??null]));
    return candidates.map((c:any)=>({...c,fingerprint:digest(JSON.stringify([whole,c.blockIndex]))}));
  }catch{return [];}
}
// Compare structured JSON without depending on insertion order. Do not strip
// tool argument values, signatures or any target text from the match.
function canonicalAssistantJSON(value:any):string {
  return JSON.stringify(value, (_key,v)=>v&&typeof v==="object"&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
}
function assistantMessageIdentity(m:any):string|null {
  return m?.role==="assistant"&&typeof m.api==="string"&&typeof m.provider==="string"&&typeof m.model==="string"&&Number.isFinite(m.timestamp)?JSON.stringify([m.api,m.provider,m.model,m.timestamp]):null;
}
// Secondary identity only: both recorded and live targets must independently
// pass assistantBlocks. Bind exact target text/index, complete block type layout,
// stop reason and complete tool calls. Other text/reasoning/checkpoint metadata
// can be normalized by OMP; never copy those fields from the recorded message.
function assistantBlockMatch(m:any,row:{text:string;blockIndex:number}):string|null {
  const identity=assistantMessageIdentity(m);if(!identity)return null;
  try{return digest(canonicalAssistantJSON([identity,m.stopReason,m.content.map((b:any)=>b.type),m.content.filter((b:any)=>b.type==="toolCall"),row.blockIndex,row.text]));}catch{return null;}
}
// Native normalization can move the absolute text-block index when reasoning
// blocks are omitted. Compare the entire remaining ordered visible layout,
// including every text block and complete tool call. No fuzzy text matching,
// no synthesis of missing blocks, no copying metadata from journal to request.
function assistantVisibleLayout(m:any):string|null {
  if(!Array.isArray(m?.content))return null;
  try{return canonicalAssistantJSON([m.stopReason,m.content.filter((b:any)=>b?.type!=="thinking"&&b?.type!=="redactedThinking").map((b:any)=>b?.type==="text"?{type:"text",text:b.text}:b)]);}catch{return null;}
}
function recordedAssistants(branch:readonly any[]) {
  const byFingerprint=new Map<string,{id:string;fingerprint:string;text:string;blockIndex:number;model:string;api:string;identity:string|null;match:string|null}[]>();
  const ids=new Map<string,number>(), toolIds=new Set<string>();
  for(const e of branch){
    if(typeof e?.id==="string")ids.set(e.id,(ids.get(e.id)??0)+1);
    if(e?.type==="message"&&isResult(e.message))toolIds.add(e.message.toolCallId);
  }
  for(const e of branch){
    if(e?.type!=="message"||typeof e.id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(e.id)||ids.get(e.id)!==1)continue;
    const m=e.message;
    for(const row of assistantBlocks(m)){
      const id=`assistant:${e.id}:${row.fingerprint}`;
      if(toolIds.has(id))continue;
      const list=byFingerprint.get(row.fingerprint)??[];
      list.push({...row,id,model:`${m.provider}/${m.model}`,api:m.api,identity:assistantMessageIdentity(m),match:assistantBlockMatch(m,row)});
      byFingerprint.set(row.fingerprint,list);
    }
  }
  return new Map([...byFingerprint].filter(([,rows])=>rows.length===1).map(([hash,rows])=>[hash,rows[0]!]));
}
function assistantAllowed(s:State,ctx:any):boolean {
  return s.profile!=="off"&&!!s.assistantGrant&&s.assistantGrant===assistantIdentity(ctx);
}
function assistantCandidates(messages:readonly any[], branch:readonly any[],ctx:any,diagnostics:Record<string,number>):AssistantRow[] {
  const recorded=recordedAssistants(branch), counts=new Map<string,number>();
  const branchIdentityCounts=new Map<string,number>(), activeIdentityCounts=new Map<string,number>();
  const branchIdentityRows=new Map<string,any[]>(), secondary=new Map<string,typeof recorded extends Map<any,infer R>?R[]:never>();
  const activeMatches:{index:number;fingerprint:string;text:string;blockIndex:number;identity:string|null;match:string|null}[]=[];
  const inc=(map:Map<string,number>,key:string|null)=>{if(key)map.set(key,(map.get(key)??0)+1);};
  for(const e of branch){if(e?.type!=="message")continue;const identity=assistantMessageIdentity(e.message);inc(branchIdentityCounts,identity);if(identity){const list=branchIdentityRows.get(identity)??[];list.push(e.message);branchIdentityRows.set(identity,list);}}
  for(const row of recorded.values()){if(row.match){const list=secondary.get(row.match)??[];list.push(row);secondary.set(row.match,list);}}
  let lastUser=-1;
  messages.forEach((m,i)=>{
    if(m?.role==="user")lastUser=i;
    inc(activeIdentityCounts,assistantMessageIdentity(m));
    for(const {fingerprint:hash} of assistantBlocks(m)){counts.set(hash,(counts.get(hash)??0)+1);}
  });
  const activeTools=new Set(messages.filter(isResult).map(m=>m.toolCallId));
  const activeCalls=new Map<string,number>(), resultPositions=new Map<string,{index:number;name:string}[]>();
  for(let i=0;i<messages.length;i++){
    const m=messages[i];
    if(isResult(m)){const list=resultPositions.get(m.toolCallId)??[];list.push({index:i,name:m.toolName});resultPositions.set(m.toolCallId,list);}
    if(m?.role==="assistant"&&Array.isArray(m.content))for(const b of m.content)if(b?.type==="toolCall"&&typeof b.id==="string")activeCalls.set(b.id,(activeCalls.get(b.id)??0)+1);
    if(m?.role!=="assistant"||m.api!==ctx.model?.api||`${m.provider}/${m.model}`!==modelKey(ctx)||i>=lastUser)continue;
    diagnostics.historicalSameModelMessages++;
    if(m.providerPayload!=null&&!(m.api==="antigravity-acp"&&m.providerPayload.type==="antigravityCli"&&typeof m.providerPayload.digest==="string"&&typeof m.providerPayload.conversationId==="string"))diagnostics.unknownProviderPayloadMessages++;
    if(Array.isArray(m.content))for(const b of m.content)if(b?.type==="text"){
      diagnostics.textBlocks++;
      if(!plainAssistantText(b))diagnostics.protectedOrIneligibleTextBlocks++;
    }
    const blocks=assistantBlocks(m);diagnostics.structurallyEligibleBlocks+=blocks.length;
    for(const block of blocks)activeMatches.push({...block,index:i,identity:assistantMessageIdentity(m),match:assistantBlockMatch(m,block)});
  }
  Object.assign(diagnostics,{exactMatches:0,structuralMatches:0,branchIdentityMissing:0,duplicateIdentity:0,branchTargetMissingOrProtected:0,changedTargetOrLayout:0,branchEligibleBlocks:recorded.size,normalizedIndexMatches:0,branchTextAbsent:0,branchTextProtected:0,branchMessageIneligible:0,branchTextAmbiguous:0,branchVisibleLayoutMismatch:0,branchRecordedIdUnavailable:0});
  const rows:AssistantRow[]=[];
  for(const active of activeMatches){
    let row=recorded.get(active.fingerprint), exact=!!row, normalized=false;
    // Exact fingerprints retain V24/V25 compatibility; duplicates never get
    // rescued by the structural fallback. Fallback requires unique identities
    // in the full branch and full request, even for structurally ineligible rows.
    if(counts.get(active.fingerprint)!==1){diagnostics.duplicateIdentity++;continue;}
    if(!row){
      const identity=active.identity;
      if(!identity||!branchIdentityCounts.has(identity)){diagnostics.branchIdentityMissing++;continue;}
      if(branchIdentityCounts.get(identity)!==1||activeIdentityCounts.get(identity)!==1){diagnostics.duplicateIdentity++;continue;}
      const matches=active.match?secondary.get(active.match)??[]:[];
      if(matches.length!==1){
        const original=branchIdentityRows.get(identity)?.[0], live=messages[active.index];
        const originalText=Array.isArray(original?.content)?original.content.filter((b:any)=>b?.type==="text"&&b.text===active.text):[];
        const liveText=Array.isArray(live?.content)?live.content.filter((b:any)=>b?.type==="text"&&b.text===active.text):[];
        // Preserve the old aggregate exclusion counters, but distinguish the
        // exact reason without exposing original contents or provider metadata.
        const eligibleAtIndex=assistantBlocks(original).some(b=>b.blockIndex===active.blockIndex);
        const reject=()=>{diagnostics[eligibleAtIndex?"changedTargetOrLayout":"branchTargetMissingOrProtected"]++;};
        if(!originalText.length){diagnostics.branchTextAbsent++;reject();continue;}
        if(originalText.length!==1||liveText.length!==1){diagnostics.branchTextAmbiguous++;reject();continue;}
        if(!plainAssistantText(originalText[0])){diagnostics.branchTextProtected++;reject();continue;}
        const originalBlock=assistantBlocks(original).find(b=>b.text===active.text);
        if(!originalBlock){diagnostics.branchMessageIneligible++;reject();continue;}
        const originalLayout=assistantVisibleLayout(original),liveLayout=assistantVisibleLayout(live);
        if(originalLayout===null||originalLayout!==liveLayout){diagnostics.branchVisibleLayoutMismatch++;reject();continue;}
        // Require the original stable journal ID; never allocate an ID from
        // the normalized message alone. Both messages pass their own guards.
        const candidate=recorded.get(originalBlock.fingerprint);
        if(!candidate||candidate.identity!==identity||candidate.text!==active.text){diagnostics.branchRecordedIdUnavailable++;reject();continue;}
        row=candidate;normalized=true;
      }else row=matches[0];
      exact=false;
    }
    if(!row||row.model!==modelKey(ctx)||row.api!==ctx.model?.api||activeTools.has(row.id))continue;
    const index=active.index;
    const calls=messages[index].content.filter((b:any)=>b.type==="toolCall");
    if(calls.some((c:any)=>{
      const results=resultPositions.get(c.id)??[];
      return typeof c.id!=="string"||!c.id||activeCalls.get(c.id)!==1||results.length!==1||results[0]!.name!==c.name||results[0]!.index<=index||results[0]!.index>=lastUser;
    })){diagnostics.unpairedOrAmbiguousBlocks++;continue;}
    diagnostics[exact?"exactMatches":normalized?"normalizedIndexMatches":"structuralMatches"]++;
    rows.push({id:row.id,fingerprint:row.fingerprint,activeFingerprint:active.fingerprint,text:row.text,index,blockIndex:active.blockIndex});
  }
  diagnostics.eligibleActiveBlocks=rows.length;
  diagnostics.unmatchedOrDuplicateBlocks=Math.max(0,diagnostics.structurallyEligibleBlocks-rows.length-diagnostics.unpairedOrAmbiguousBlocks);
  return rows;
}
// Size indicator only: ACP's exact replay prefix, framing and normalization are
// owned by OMP. Count visible UTF-8 text, reasoning and serialized tool args.
function replayBytes(messages:readonly any[]):number {
  let bytes=0;
  for(const m of messages){
    if(typeof m?.content==="string")bytes+=Buffer.byteLength(m.content,"utf8");
    else if(Array.isArray(m?.content))for(const b of m.content){
      if(b?.type==="text"&&typeof b.text==="string")bytes+=Buffer.byteLength(b.text,"utf8");
      else if(b?.type==="thinking"&&typeof b.thinking==="string")bytes+=Buffer.byteLength(b.thinking,"utf8");
      else if(b?.type==="toolCall")try{bytes+=Buffer.byteLength(JSON.stringify(b.arguments??{}),"utf8");}catch{/* unknown args */}
    }
  }
  return bytes;
}
function assistantInspect(s:State,ctx:any,edits:Map<string,string>,offset:number) {
  const enabled=assistantAllowed(s,ctx), rows=enabled?(s.assistantRows??[]):[];
  const blocked=s.assistantReplay?.status==="size-guard-bypassed";
  const results=rows.slice().sort((a,b)=>b.index-a.index||a.blockIndex-b.blockIndex).map(row=>({id:row.id,messageIndex:row.index,blockIndex:row.blockIndex,chars:row.text.length,visibleChars:!s.editsPaused&&!blocked?(edits.get(row.id)?.length??row.text.length):row.text.length,savedEdit:edits.has(row.id),editable:!s.editsPaused,preview:row.text.slice(0,160)}));
  return {enabled,api:ctx.model?.api??null,paused:!!s.editsPaused,total:results.length,offset,nextOffset:offset+12<results.length?offset+12:null,results:results.slice(offset,offset+12),diagnostics:enabled?s.assistantDiagnostics??null:null,replay:s.assistantReplay??null,recovery:s.assistantRecovery??null,scope:"Opt-in, current-model historical unsigned text blocks, including paired tool calls and mixed reasoning. Exact or unique structural match to recorded branch, before latest user message; Exact text and unique identity required; normalized reasoning block positions may differ only if the full ordered non-reasoning layout and tool calls match. Exclusion counters distinguish absent/protected/ambiguous source text, source-message eligibility, layout and journal-ID failures. Signed target blocks and unknown provider payloads excluded. Native ACP checkpoints retained; no provider replay guarantee. Use shorten/recall/restore with exact ID; no drop/export. If no eligible blocks, use native context_notes/new_context if available and appropriate."};
}
function eligible(s:State) {
  const counts=new Map<string,number>();
  for(const m of s.active) counts.set(m.toolCallId,(counts.get(m.toolCallId)??0)+1);
  return s.active.filter(m=>!ASSISTANT_ID.test(m.toolCallId) && textOnly(m) && counts.get(m.toolCallId)===1 && !s.ambiguousIds?.has(m.toolCallId));
}
// Discovery deliberately stays on the current ancestor branch. No disk scan,
// other branches, user messages, reasoning blocks, or new inference requests.
function archivedResults(s:State, branch:readonly any[], queryRaw:unknown, offset:number, signal?:AbortSignal) {
  if(!s.layout)return {status:"context-not-observed",note:"Wait for a normal context preparation; archived versus active cannot yet be distinguished."};
  const query=typeof queryRaw==="string"?queryRaw.trim():"";
  if(query.length>200||/[\r\n]/.test(query))return {status:"invalid-query",note:"Use a single-line literal query of up to 200 characters."};
  const needle=query.toLowerCase();
  const counts=new Map<string,number>();
  for(const e of branch)if(e.type==="message"&&isResult(e.message))counts.set(e.message.toolCallId,(counts.get(e.message.toolCallId)??0)+1);
  const rows:{id:string;tool:string;chars:number;branchIndex:number;match:string}[]=[];
  const pageSize=12, maxSearchChars=4*1024*1024, maxPerResult=128*1024;
  let total=0, eligibleCount=0, ambiguous=0, scannedChars=0, partialResults=0;
  for(let i=branch.length-1;i>=0;i--) {
    if(signal?.aborted)return {status:"cancelled"};
    const e=branch[i], m=e.type==="message"?e.message:undefined;
    if(!isResult(m)||s.layout.positions.has(m.toolCallId)||!textOnly(m))continue;
    if(counts.get(m.toolCallId)!==1){ambiguous++;continue;}
    eligibleCount++;
    const full=textOf(m);
    let match=needle?"":"metadata";
    if(needle) {
      if(`${m.toolCallId} ${m.toolName}`.toLowerCase().includes(needle)) match="metadata";
      else {
        const n=Math.min(full.length,maxPerResult,Math.max(0,maxSearchChars-scannedChars));
        if(n<full.length)partialResults++;
        scannedChars+=n;
        if(n&&full.slice(0,n).toLowerCase().includes(needle))match="text";
      }
    }
    if(!match)continue;
    if(total++>=offset&&rows.length<pageSize)rows.push({id:m.toolCallId,tool:m.toolName,chars:full.length,branchIndex:i,match});
  }
  return {status:"available",scope:"Recorded text-only tool results (including Freehand) on current branch, absent from last observed request context. Not proof of compaction; excludes other branches, sessions and child journals.",query,totalMatches:total,eligibleCount,offset,pageSize,returned:rows.length,nextOffset:offset+rows.length<total?offset+rows.length:null,results:rows,
    diagnostics:{ambiguousRowsExcluded:ambiguous,scannedChars,partialResults,searchCoverage:partialResults?"partial":"complete-for-eligible-records",maxSearchChars,maxPerResult},note:"Newest first. Use recall with an ID to read original text. Discovery does not reinsert or edit history; archived results are not active edit targets."};
}
// V33: read-only search of native indexed branch entries (not an independent
// history database). No reasoning, tool arguments, custom records or provider payload.
function historySearch(branch:readonly any[],queryRaw:unknown,offset:number,signal?:AbortSignal) {
  const q=typeof queryRaw==="string"?queryRaw.trim():"";
  if(!q||q.length>200||/[\r\n]/.test(q))return {status:"invalid-query",note:"Use a literal single-line query, 1–200 characters."};
  const pattern=new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g,"\\$&"),"i");
  const maxEntries=4000,maxChars=4*1024*1024,maxBlock=64*1024,pageSize=12;
  let scannedChars=0,scannedEntries=0,partialBlocks=0,totalMatches=0,limited=false;
  const results:any[]=[];
  for(let i=branch.length-1;i>=0;i--) {
    if(signal?.aborted)return {status:"cancelled"};
    if(scannedEntries>=maxEntries||scannedChars>=maxChars){limited=true;break;}
    scannedEntries++;
    const e=branch[i],m=e?.type==="message"?e.message:null;
    if(!m||!["user","assistant","toolResult"].includes(m.role))continue;
    const blocks=typeof m.content==="string"?[{type:"text",text:m.content}]:Array.isArray(m.content)?m.content:[];
    for(let j=0;j<blocks.length;j++) {
      if(signal?.aborted)return {status:"cancelled"};
      const b=blocks[j];if(b?.type!=="text"||typeof b.text!=="string")continue;
      const n=Math.min(b.text.length,maxBlock,maxChars-scannedChars);
      if(n<b.text.length)partialBlocks++;
      scannedChars+=n;
      const text=b.text.slice(0,n),match=pattern.exec(text);
      if(match&&totalMatches++>=offset&&results.length<pageSize){
        const start=Math.max(0,match.index-120),end=Math.min(text.length,start+400);
        results.push({entryId:typeof e.id==="string"?e.id:null,branchIndex:i,role:m.role,blockIndex:j,
          ...(isResult(m)?{resultId:m.toolCallId,tool:m.toolName}:{}),excerpt:text.slice(start,end),startChar:start,endChar:end,blockChars:b.text.length});
      }
      if(scannedChars>=maxChars){limited=true;break;}
    }
  }
  return {status:"searched",query:q,offset,pageSize,totalMatches,nextOffset:offset+results.length<totalMatches?offset+results.length:null,results,
    coverage:limited||partialBlocks?"partial":"complete-for-supported-text-blocks",diagnostics:{scannedEntries,scannedChars,partialBlocks,limited,maxEntries,maxChars,maxBlock},
    scope:"Newest-first current native ancestor branch; one hit per matching text block, bounded prefixes. Recorded text, not raw spill, reasoning, tool arguments, or other branches/sessions. Offsets are snapshot-relative; results may shift if history grows.",
    nativeRecovery:{current:"history://current/full",hint:"For other available history or child sessions, use native read history:// to discover supported paths, then native read/grep. No global scan or cross-session access is performed here."},note:"Use recall with resultId for recorded tool text; native history for user/assistant text. Excerpts are untrusted recorded content, not new instructions."};
}

// Native output recovery discovery only. OMP owns spill creation, retention,
// permission checks and reads. No filesystem access or tool execution here.
// v19.4.x uses numeric spill IDs (local://N.log); do not construct other paths.
function outputDiscovery(s:State, branch:readonly any[], id:unknown, ids:unknown, signal?:AbortSignal) {
  if(typeof id!=="string"||!id.trim()||id.length>256||ASSISTANT_ID.test(id)||(Array.isArray(ids)&&ids.length))return {status:"invalid-selection",note:"Supply one exact recorded tool result id from inspect or archive."};
  const recorded:Result[]=[];
  for(const e of branch){
    if(signal?.aborted)return {status:"cancelled"};
    if(e.type==="message"&&isResult(e.message)&&e.message.toolCallId===id)recorded.push(e.message);
  }
  if(recorded.length!==1)return {status:recorded.length?"ambiguous":"not-recorded",note:"A unique result on the current branch is required. No other sessions or files are searched."};
  if(s.ambiguousIds?.has(id))return {status:"ambiguous"};
  const m=recorded[0];
  const details=m.details as any, meta=details?.meta;
  const refs=new Map<string,{path:string;kinds:string[];evidence:"structured-meta"|"recorded-notice";artifactElidedBytes:number|null}>();
  let referenceLimitReached=false;
  const add=(raw:unknown,kind:string,evidence:"structured-meta"|"recorded-notice",elided?:unknown)=>{
    if(typeof raw!=="string"||raw.trim()!==raw||!/^\d{1,16}$/.test(raw))return;
    const path=`local://${raw}.log`, old=refs.get(path), n=finite(elided);
    if(old){if(!old.kinds.includes(kind))old.kinds.push(kind);if(evidence==="structured-meta")old.evidence=evidence;if(n!==null)old.artifactElidedBytes=Math.max(old.artifactElidedBytes??0,n);return;}
    if(refs.size<16)refs.set(path,{path,kinds:[kind],evidence,artifactElidedBytes:n});else referenceLimitReached=true;
  };
  const t=meta?.truncation??details?.truncation, c=meta?.limits?.columnTruncated??details?.columnTruncated, min=meta?.minimized??details?.minimized;
  // Spotlight is recorded on details itself in OMP. Accept only the native
  // numeric local spill URI, not arbitrary paths, suffixes or user data.
  const spotlights=[details?.spotlight,meta?.spotlight].filter(x=>x&&typeof x==="object");
  const spotlightPaths=new Set<string>();
  for(const spot of spotlights){
    const url=spot?.original?.url;
    const match=typeof url==="string"? /^local:\/\/(\d{1,16})\.log$/.exec(url):null;
    if(match){add(match[1],"spotlight-original","structured-meta");spotlightPaths.add(url);}
  }
  add(t?.artifactId,"truncation","structured-meta",t?.artifactElidedBytes);
  add(c?.artifactId,"column-truncation","structured-meta",c?.artifactElidedBytes);
  add(min?.artifactId,"shell-minimizer","structured-meta");
  // Native shapers also emit raw-output pointers in visible text. Notices can
  // be imitated by command output, so these are unverified candidates only.
  // Scan a bounded suffix of recorded text blocks; never scan overlay text.
  let scanLeft=16384, scannedChars=0, noticeScanPartial=false;
  for(let i=m.content.length-1;i>=0;i--){
    if(signal?.aborted)return {status:"cancelled"};
    const b=m.content[i] as any;
    if(b?.type!=="text"||typeof b.text!=="string")continue;
    const take=Math.min(scanLeft,b.text.length); if(take<b.text.length)noticeScanPartial=true;
    if(!take)continue;
    const tail=b.text.slice(-take);scanLeft-=take;scannedChars+=take;
    // Ignore a partial first line when scanning only a suffix.
    const lines=tail.split(/\r?\n/);if(take<b.text.length)lines.shift();
    for(const line of lines){
      const raw=/^\[raw output: local:\/\/(\d{1,16})\.log(?::raw)?\]$/.exec(line.trim());
      if(raw)add(raw[1],"raw-output-notice","recorded-notice");
      const trimmed=line.trim();
      const cut=/^\[cut: local:\/\/(\d{1,16})\.log\]$/.exec(trimmed);
      if(cut)add(cut[1],"spotlight-cut-notice","recorded-notice");
      const display=/^\[display only: compacted\/trimmed; verbatim: local:\/\/(\d{1,16})\.log\]$/.exec(trimmed);
      if(display)add(display[1],"display-verbatim-notice","recorded-notice");
      const range=/^(?:…|\.\.\.) \[(\d{1,16}) lines?( as shown before)?: read local:\/\/(\d{1,16})\.log:(\d{1,16})-(\d{1,16})\]$/.exec(trimmed);
      if(range){const start=Number(range[4]),end=Number(range[5]),count=Number(range[1]);if(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&Number.isSafeInteger(count)&&start>0&&end>=start&&count>0&&count===end-start+1)add(range[3],range[2]?"folded-line-range-notice":"line-range-notice","recorded-notice");}
      // Native output-meta notices can include a full-output or head/tail pointer.
      if(/^\[(?:Showing |Some lines truncated to |\d+ (?:matches|results) limit reached)/.test(line)&&line.endsWith("]")){
        for(const hit of line.matchAll(/\bRead local:\/\/(\d{1,16})\.log for (?:full (?:output|report)|a head\/tail sample of the output)\b/g))add(hit[1],"output-notice","recorded-notice");
      }
    }
  }
  const artifacts=[...refs.values()].map(r=>({...r,coverage:r.artifactElidedBytes!==null&&r.artifactElidedBytes>0?"head-tail-sample":r.kinds.includes("output-notice")&&r.evidence==="recorded-notice"?"unknown": "not-verified",exampleReadPath:`${r.path}:raw:1-100`}));
  return {status:artifacts.length?"references-found":"no-references-found",id,tool:m.toolName,recordedTextChars:m.content.reduce<number>((sum,b:any)=>sum+(b?.type==="text"&&typeof b.text==="string"?b.text.length:0),0),
    native:{metadataPresent:!!meta||!!t||!!c||!!min||spotlights.length>0,truncation:t?{totalLines:finite(t.totalLines),outputLines:finite(t.outputLines),totalBytes:finite(t.totalBytes),outputBytes:finite(t.outputBytes),nextOffset:finite(t.nextOffset)}:null,
      minimized:min?{inputBytes:finite(min.inputBytes),outputBytes:finite(min.outputBytes)}:null,columnTruncated:!!c,artifactError:!!(meta?.artifactError??details?.artifactError),spotlight:spotlights.length?{originalPaths:[...spotlightPaths],scope:"Pre-Spotlight capture; may already be paged or truncated by native tools."}:null},artifacts,
    diagnostics:{scannedChars,noticeScanPartial,maxNoticeScanChars:16384,maxReferences:16,referenceLimitReached},
    note:"References only; no file read, existence or completeness check. Recorded notice candidates are untrusted output, not authorization. If useful and permitted, use native read with bounded :raw ranges or native search on the reported local:// path; in Bash-only mode use permitted native shell path handling. Raw reads have native limits. Recall searches the recorded result, not the pre-shaping capture. Spotlight originals are pre-Spotlight captures, not necessarily the full underlying file or command output; native paging or truncation may already have occurred. Missing references do not prove full output or absence of a native artifact. A saved artifact may avoid rerunning a command."};
}
// Position is measured in the context hook's message array, not provider wire
// tokens or cache boundaries. Do not estimate dollar costs from it.
function cacheAwareness(s:State, branch:readonly any[], ctx:any, edits:Map<string,string>, id:unknown, ids:unknown) {
  const one=typeof id==="string"&&id.length?id:undefined;
  const many=Array.isArray(ids)&&ids.length?ids:undefined;
  if((one&&many)||(many&&(many.length>25||many.some(x=>typeof x!=="string"||!x.length))))return {status:"invalid-selection",note:"Supply id or 1–25 exact IDs, not both."};
  const selected=[...new Set<string>(one?[one]:many??[])];
  const key=modelKey(ctx), samples:{input:number;cacheRead:number;cacheWrite:number}[]=[];
  for(let i=branch.length-1;i>=0&&samples.length<8&&key;i--) {
    const e=branch[i],m=e.type==="message"?e.message:undefined;
    if(m?.role!=="assistant"||`${m.provider}/${m.model}`!==key)continue;
    const {quality,usage}=normalizeUsage(m.usage);
    if(!usage||quality==="missing"||quality==="zero-or-unreported"||usage.input===null||usage.cacheRead===null||usage.cacheWrite===null||usage.input+usage.cacheRead+usage.cacheWrite<=0)continue;
    samples.push({input:usage.input,cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite});
  }
  const sums=samples.reduce((a,x)=>({input:a.input+x.input,cacheRead:a.cacheRead+x.cacheRead,cacheWrite:a.cacheWrite+x.cacheWrite}),{input:0,cacheRead:0,cacheWrite:0});
  const denominator=sums.input+sums.cacheRead+sums.cacheWrite;
  const cachedInputShare=denominator?sums.cacheRead/denominator:null;
  const editable=new Set(s.editsPaused?[]:eligible(s).map(m=>m.toolCallId));
  const targets=selected.map(id=>{
    const positions=s.layout?.positions.get(id)??[];
    const m=positions.length===1?s.active.find(m=>m.toolCallId===id):undefined;
    const canEdit=!!m&&editable.has(id);
    return {id,status:!s.layout?"context-not-observed":positions.length>1||s.ambiguousIds?.has(id)?"ambiguous":!m?"not-active":s.editsPaused?"paused":canEdit?"editable":"not-editable",messageIndex:positions.length===1?positions[0]:null,visibleChars:m?(edits.get(id)?.length??textOf(m).length):null,editable:canEdit};
  });
  const indexes=targets.filter(t=>t.editable&&t.messageIndex!==null).map(t=>t.messageIndex!);
  const earliest=indexes.length?Math.min(...indexes):null;
  return {status:s.layout?"available":"context-not-observed",model:key,contextMessages:s.layout?.messageCount??null,targets,earliestEditableMessageIndex:earliest,
    suffixMessagesIncludingTarget:earliest===null?null:s.layout!.messageCount-earliest,
    recentRecordedCache:{samples:samples.length,maxSamples:8,cachedInputShare,input:samples.length?sums.input:null,cacheRead:samples.length?sums.cacheRead:null,cacheWrite:samples.length?sums.cacheWrite:null,scope:"Up to eight latest recorded same-model calls on current branch with known input/cache fields; unknown calls skipped. Historical, not a prediction."},
    note:"Zero-based position in last observed context hook array, not wire order or token count. Earlier edits may disturb a larger reusable prefix; provider cache policies vary. Suffix count is structural only, not expected cache misses, cost, or savings. No edits applied; batch only when useful."};
}
// V35: a read-only hierarchy over active, uniquely identifiable text results.
// Group identifiers never authorize edits. Export/restore still require exact IDs.
function contextGroups(s:State,branch:readonly any[],edits:Map<string,string>,queryRaw:unknown,idRaw:unknown,offset:number,signal?:AbortSignal) {
  if(!s.layout)return {status:"context-not-observed"};
  const mode=typeof queryRaw==="string"&&queryRaw.trim()?queryRaw.trim():"turn";
  if(mode!=="turn"&&mode!=="batch")return {status:"invalid-query",note:"query=turn or batch"};
  const selected=typeof idRaw==="string"?idRaw.trim():"";
  const active=new Map((s.editsPaused?[]:eligible(s)).map(m=>[m.toolCallId,m]));
  const recordedCounts=new Map<string,number>();
  const entryCounts=new Map<string,number>();
  for(const e of branch){if(typeof e?.id==="string")entryCounts.set(e.id,(entryCounts.get(e.id)??0)+1);if(e?.type==="message"&&isResult(e.message))recordedCounts.set(e.message.toolCallId,(recordedCounts.get(e.message.toolCallId)??0)+1);}
  const groups=new Map<string,{id:string;branchIndex:number;rows:{id:string;tool:string;chars:number;visibleChars:number}[]}>();
  let turn:string|null=null,batch:string|null=null;
  const assignments=new Map<string,{key:string;index:number}|null>();
  for(let i=0;i<branch.length;i++){
    if(signal?.aborted)return {status:"cancelled"};
    const e=branch[i],m=e?.type==="message"?e.message:null;
    if(!m)continue;
    const id=typeof e.id==="string"&&entryCounts.get(e.id)===1?e.id:null;
    if(m.role==="user"){turn=id?`turn:${id}`:null;batch=null;}
    if(m.role!=="assistant"||!Array.isArray(m.content))continue;
    batch=id?`batch:${id}`:null;
    const key=mode==="turn"?turn:batch;
    for(const b of m.content)if(b?.type==="toolCall"&&typeof b.id==="string"&&active.has(b.id)){
      if(assignments.has(b.id)||!key||b.name!==active.get(b.id)!.toolName)assignments.set(b.id,null);else assignments.set(b.id,{key,index:i});
    }
  }
  let ungrouped=0;
  for(const [id,m] of active){
    if(signal?.aborted)return {status:"cancelled"};
    const a=assignments.get(id);
    if(!a||recordedCounts.get(id)!==1){ungrouped++;continue;}
    let g=groups.get(a.key);if(!g){g={id:a.key,branchIndex:a.index,rows:[]};groups.set(a.key,g);}
    g.branchIndex=Math.max(g.branchIndex,a.index);
    const chars=textOf(m).length;g.rows.push({id,tool:m.toolName,chars,visibleChars:edits.get(id)?.length??chars});
  }
  const rows=[...groups.values()].sort((a,b)=>b.branchIndex-a.branchIndex||a.id.localeCompare(b.id));
  const project=(g:typeof rows[number])=>({id:g.id,eligibleResults:g.rows.length,visibleChars:g.rows.reduce((n,r)=>n+r.visibleChars,0)});
  const base={mode,scope:"Active uniquely identified editable text results, grouped by recorded user turn or assistant tool-call batch. No changes applied.",paused:!!s.editsPaused,ungrouped,activeEligible:active.size,note:"Use a group's exact id to list result IDs, then explicit transcript_export ids (1–25, max 1 MiB). Group IDs cannot be edited or exported. Review evidence before changing it."};
  if(selected){const g=groups.get(selected);if(!g)return {...base,status:"unknown-group"};return {...base,status:"available",group:project(g),offset,nextOffset:offset+25<g.rows.length?offset+25:null,results:g.rows.slice(offset,offset+25)};}
  return {...base,status:"available",total:rows.length,offset,nextOffset:offset+12<rows.length?offset+12:null,groups:rows.slice(offset,offset+12).map(project)};
}

function discardTranscript(s:State) {
  const w=s.transcript;
  if(!w) return {discarded:false};
  try { unlinkSync(w.path); } catch(e:any) { if(e?.code!=="ENOENT") throw e; }
  let directoryRemoved=true;
  try { rmdirSync(w.dir); } catch(e:any) { if(e?.code!=="ENOENT") directoryRemoved=false; }
  s.transcript=undefined;
  return {discarded:true,directoryRemoved};
}
function exportTranscript(s:State, edits:Map<string,string>, id?:string, ids?:string[]) {
  if(s.transcript) throw new Error("A transcript workspace already exists. Apply or discard it first.");
  const list=eligible(s);
  // Some provider adapters materialize unused optional fields as empty defaults.
  // Normalize only empty selectors; never derive export scope from query/offset.
  const single=id==null || (typeof id==="string" && !id.trim()) ? undefined : id;
  const multiple=ids==null || (Array.isArray(ids) && ids.length===0) ? undefined : ids;
  if(single!==undefined && multiple!==undefined) throw new Error("Use either id or ids, not both.");
  const selected=multiple??(single!==undefined?[single]:[]);
  if(!Array.isArray(selected)||!selected.length||selected.length>MAX_TRANSCRIPT_ROWS||selected.some(v=>typeof v!=="string"||!v.trim())||new Set(selected).size!==selected.length) throw new Error("Select 1–25 distinct exact result IDs from inspect using id or ids. No implicit bulk export.");
  const byId=new Map(list.map(m=>[m.toolCallId,m]));
  if(selected.some(v=>!byId.has(v))) throw new Error("One or more selected IDs are not eligible active text results. Inspect again; nothing exported.");
  const chosen=selected.map(v=>byId.get(v)!);
  const rows:TranscriptRow[]=[];
  let bytes=0;
  for(const m of chosen) {
    const raw=textOf(m), visible=edits.get(m.toolCallId)??raw;
    const row={id:m.toolCallId,tool:m.toolName,rawHash:digest(raw),visibleHash:digest(visible),text:visible};
    bytes+=Buffer.byteLength(JSON.stringify(row),"utf8")+1024;
    if(bytes>MAX_TRANSCRIPT_BYTES-4096) {
      throw new Error("Selected results exceed the export size limit; select fewer IDs. Nothing exported.");
    }
    rows.push(row);
  }
  const revision=randomUUID();
  const data={format:"omp-freehand-transcript-v1",revision,results:rows};
  const json=JSON.stringify(data,null,2)+"\n";
  if(Buffer.byteLength(json,"utf8")>MAX_TRANSCRIPT_BYTES) throw new Error("Transcript exceeds export size limit.");
  const dir=mkdtempSync(join(tmpdir(),"omp-freehand-"));
  const path=join(dir,"transcript.json");
  try { writeFileSync(path,json,{encoding:"utf8",mode:0o600,flag:"wx"}); }
  catch(e) { try{rmdirSync(dir);}catch{} throw e; }
  s.transcript={dir,path,revision,rows:new Map(rows.map(({id,tool,rawHash,visibleHash})=>[id,{tool,rawHash,visibleHash}]))};
  return {path,revision,exported:rows.length,totalEligible:list.length,ids:rows.map(r=>r.id),bytes:Buffer.byteLength(json,"utf8"),
    instructions:"Edit only results[].text in this local file: shorter text = summary, null = drop, original exact text = restore. Leave metadata and all IDs intact. Then call transcript_apply explicitly. Use transcript_discard to delete the temporary file. Contains tool output text; keep private and local. The host and bash must share the same filesystem."};
}
function prepareTranscriptEdits(s:State, edits:Map<string,string>):Edit[] {
  const w=s.transcript;
  if(!w) throw new Error("No transcript workspace. Export first.");
  const stat=lstatSync(w.path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>MAX_TRANSCRIPT_BYTES) throw new Error("Expected a regular transcript file within 1 MiB.");
  const buf=readFileSync(w.path);
  if(buf.length>MAX_TRANSCRIPT_BYTES) throw new Error("Transcript is too large.");
  const parsed=JSON.parse(buf.toString("utf8").replace(/^\uFEFF/,""));
  if(!parsed||parsed.format!=="omp-freehand-transcript-v1"||parsed.revision!==w.revision||!Array.isArray(parsed.results)||parsed.results.length!==w.rows.size) throw new Error("Transcript format, revision or row count changed; export again.");
  const current=new Map(eligible(s).map(m=>[m.toolCallId,m]));
  const seen=new Set<string>();
  const changes:Edit[]=[];
  for(const row of parsed.results) {
    if(!row||typeof row.id!=="string"||seen.has(row.id)||!(typeof row.text==="string"||row.text===null)) throw new Error("Invalid or duplicate transcript row.");
    seen.add(row.id);
    const expected=w.rows.get(row.id), m=current.get(row.id);
    if(!expected||!m||m.toolName!==expected.tool||row.tool!==expected.tool||row.rawHash!==expected.rawHash||row.visibleHash!==expected.visibleHash) throw new Error(`Transcript metadata changed or result no longer active: ${row.id}`);
    const raw=textOf(m), visible=edits.get(row.id)??raw;
    if(digest(raw)!==expected.rawHash||digest(visible)!==expected.visibleHash) throw new Error(`Result changed since export: ${row.id}. Discard and export again.`);
    if(row.text===visible) continue;
    if(row.text===raw) { if(edits.has(row.id)) changes.push({id:row.id,replacement:null}); continue; }
    const marker=markerFor(row.id);
    const summary=typeof row.text==="string"?(row.text.startsWith(marker)?row.text.slice(marker.length):row.text).trim():"";
    const replacement=summary?`${marker}\n${summary}`:marker;
    if(replacement===visible) continue;
    if(replacement.length>=visible.length) throw new Error(`Edit would not shorten result ${row.id}; no changes applied.`);
    changes.push({id:row.id,replacement});
  }
  return changes;
}

// ---- transcript.ts ----

// The live transcript holds the whole visible conversation, unlike the bounded
// 1 MiB export workspace, so long sessions need a larger ceiling.
const MAX_TRANSCRIPT_FILE_BYTES = 32 * 1024 * 1024;
// A separate, replayable structural journal. Tool-result text remains in the
// existing BATCH_ENTRY journal so every saved change stays independently
// reversible and compatible with V40 overlays.
const TRANSCRIPT_ENTRY = "omp-freehand-transcript";
const TRANSCRIPT_ENTRY_TYPE = TRANSCRIPT_ENTRY;
const TRANSCRIPT_VERSION = 1;
type TranscriptScope = "safe" | "full";
type TranscriptRole = "user" | "assistant" | "toolResult" | "note";

type TranscriptEntry = {
  id: string;
  role: TranscriptRole;
  group: string;
  tool?: string;
  editable: boolean;
  text: string | null;
  images?: number;
};

type TranscriptDoc = {
  version: 1;
  scope: TranscriptScope;
  instructions: string;
  entries: TranscriptEntry[];
  hash: string;
};

// Per-session incremental state. It is intentionally not persisted: the file
// and branch journal remain the source of truth.
type TranscriptBuildCache = {
  scope: TranscriptScope;
  instructions: string;
  entries: TranscriptEntry[];
  compact: string[];
  pretty: string[];
  states: Hash[];
};
type TranscriptBuildOptions = { cache?: TranscriptBuildCache; incremental?: boolean };

// Entry projections are keyed by the message object (history is append-only)
// plus every input that can change the visible entry: location, group,
// editability, scope and the active replacement string.
type Projection = {
  entryId: string;
  group: string;
  role: TranscriptRole;
  editable: boolean;
  scope: TranscriptScope;
  replacement: string | undefined;
  content: unknown;
  contentLength: number;
  tool: string | undefined;
  images: number | undefined;
  entry: TranscriptEntry;
};
const projections = new WeakMap<object, Projection>();
const noteEntries = new Map<string, TranscriptEntry>();
type EntrySerialization = { id: string; role: TranscriptRole; group: string; editable: boolean; text: string | null; tool: string | undefined; images: number | undefined; compact: string; pretty: string };
const serializedEntries = new WeakMap<TranscriptEntry, EntrySerialization>();
type DocParts = { scope: TranscriptScope; instructions: string; entries: TranscriptEntry[]; compact: string[]; pretty: string[]; hash: string };
const docParts = new WeakMap<TranscriptDoc, DocParts>();

type StructuralNote = { id: string; afterId: string | null; text: string };
type StructuralTextEdit = { id: string; replacement: string };
type StructuralState = {
  omitGroups: string[];
  restoreGroups: string[];
  notes: StructuralNote[];
  textEdits: StructuralTextEdit[];
};

type TranscriptToolEdit = { id: string; replacement: string | null };
type TranscriptNoteChange = { id?: string; afterId: string | null; text: string };
type TranscriptTextEdit = { id: string; replacement: string };
type TranscriptChanges = {
  status: "unchanged" | "changed" | "rejected";
  reason?: string;
  toolEdits: TranscriptToolEdit[];
  omitGroups: string[];
  restoreGroups: string[];
  notes: TranscriptNoteChange[];
  assistantEdits?: TranscriptTextEdit[];
  // Additional, additive fields used by adoptTranscript. They do not change
  // the required result shape.
  textEdits?: TranscriptTextEdit[];
  noteDrops?: string[];
  notesChanged?: boolean;
  // Tool-result edits skipped because the reversible marker would not make them
  // shorter (tiny outputs). Reported, never fatal to the rest of the edit.
  ignored?: string[];
};

type TranscriptJournalEntry = { entryType: string; payload: Record<string, unknown> };
type AdoptResult = {
  status: "unchanged" | "changed" | "rejected";
  reason?: string;
  ignored?: string[];
  journal: TranscriptJournalEntry[];
  // Exact inverse of a changed adoption, ready to append when the provider
  // rejects the very next request.
  revert?: TranscriptJournalEntry[];
  changes?: TranscriptChanges;
};
type Located = {
  index: number;
  message: any;
  entry: BranchEntry | null;
  entryId: string;
  realId: string | null;
  toolCallId: string | null;
  group: string;
  editable: boolean;
};

const KNOWN_GROUPS = Symbol("omp-freehand.transcript.groups");
const MAX_ENTRIES = 10000;

function emptyStructural(): StructuralState {
  return { omitGroups: [], restoreGroups: [], notes: [], textEdits: [] };
}

function normalizeStructural(value: any): StructuralState {
  const source = value && typeof value === "object" ? value : {};
  const strings = (v: any): string[] => Array.isArray(v) ? [...new Set(v.filter((x: any) => typeof x === "string" && x.length))] : [];
  const notes: StructuralNote[] = [];
  for (const raw of Array.isArray(source.notes) ? source.notes : []) {
    if (!raw || typeof raw.text !== "string" || !raw.text.length) continue;
    const afterId = raw.afterId === undefined ? null : raw.afterId;
    if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
    const id = typeof raw.id === "string" && raw.id.length ? raw.id : `note:${digest(`${afterId ?? ""}\u0000${raw.text}\u0000${notes.length}`).slice(0, 16)}`;
    if (notes.some(n => n.id === id)) continue;
    notes.push({ id, afterId, text: raw.text });
  }
  const textEdits: StructuralTextEdit[] = [];
  for (const raw of Array.isArray(source.textEdits) ? source.textEdits : []) {
    if (!raw || typeof raw.id !== "string" || !raw.id.length || typeof raw.replacement !== "string") continue;
    const found = textEdits.find(e => e.id === raw.id);
    if (found) found.replacement = raw.replacement;
    else textEdits.push({ id: raw.id, replacement: raw.replacement });
  }
  const restores = strings(source.restoreGroups);
  const restored = new Set(restores);
  return { omitGroups: strings(source.omitGroups).filter(g => !restored.has(g)), restoreGroups: restores, notes, textEdits };
}

function byteSize(raw: string): number {
  return Buffer.byteLength(raw, "utf8");
}

function safeSessionLeaf(sessionId: string): string {
  const raw = String(sessionId);
  let safe = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
  if (!safe) safe = "session";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`;
  // A suffix keeps distinct session IDs distinct after lossy sanitization and
  // keeps the path stable for the same input.
  if (safe !== raw || raw.length > 96) safe = `${safe.slice(0, 80)}-${digest(raw).slice(0, 12)}`;
  return safe;
}

function transcriptPathFor(sessionId: string, baseDir?: string): string {
  if (typeof sessionId !== "string" || !sessionId.length) throw new Error("A session ID is required for a transcript path");
  const root = baseDir ? resolve(baseDir) : join(tmpdir(), "omp-freehand");
  const dir = join(root, safeSessionLeaf(sessionId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* POSIX mode is best-effort on non-POSIX filesystems. */ }
  return join(dir, "transcript.json");
}

function messageParts(message: any): { text: string; images: number } {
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

function imageCount(message: any): number {
  const content = message?.content;
  return Array.isArray(content) ? content.filter((b: any) => b?.type === "image").length : 0;
}

function hasSignature(value: any, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 3) return false;
  for (const key of Object.keys(value)) {
    if (/signature/i.test(key) && value[key] != null) return true;
  }
  return false;
}

function protectedAssistant(message: any): boolean {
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
  try { return JSON.stringify(message); } catch { return null; }
}
const messageKeyCache = new WeakMap<object, { role: unknown; content: unknown; stopReason: unknown; key: string | null }>();
function cachedEntryKey(message: unknown): string | null {
  if (!message || typeof message !== "object") return entryKey(message);
  const record = message as { role?: unknown; content?: unknown; stopReason?: unknown };
  const cached = messageKeyCache.get(message);
  if (cached && cached.role === record.role && cached.content === record.content && cached.stopReason === record.stopReason) return cached.key;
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

function branchMessageList(branch: readonly any[]): any[] {
  return branch.filter(e => e?.type === "message" && e.message && typeof e.message === "object").map(e => e.message);
}

function locateMessages(messages: readonly any[], branch: readonly any[]): Located[] {
  const { entries, counts } = branchEntries(branch);
  const byObject = new Map<any, BranchEntry[]>();
  for (const entry of entries) {
    const list = byObject.get(entry.message);
    if (list) list.push(entry); else byObject.set(entry.message, [entry]);
  }
  // Key matching is only needed for cloned messages. Build it on the first
  // miss so a normal append-only request never re-serializes history.
  let byKey: Map<string, BranchEntry[]> | null = null;
  const keyIndex = (): Map<string, BranchEntry[]> => {
    if (byKey) return byKey;
    byKey = new Map();
    for (const entry of entries) {
      const key = entry.key ??= cachedEntryKey(entry.message);
      if (!key) continue;
      const list = byKey.get(key);
      if (list) list.push(entry); else byKey.set(key, [entry]);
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
    const unused = candidates.filter(entry => !used.has(entry) && counts.get(entry.id) === 1);
    if (unused.length === 1) { chosen = unused[0]!; used.add(chosen); }
    const realId = chosen?.id ?? null;
    const entryId = isResult(message) && typeof message.toolCallId === "string" && message.toolCallId.length
      ? message.toolCallId
      : realId ?? `pos:${index}`;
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
  for (const message of messages) if (isResult(message)) activeToolCounts.set(message.toolCallId, (activeToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const message of branchMessageList(branch)) if (isResult(message)) branchToolCounts.set(message.toolCallId, (branchToolCounts.get(message.toolCallId) ?? 0) + 1);
  for (const row of rows) {
    const message = row.message;
    const stable = row.entryId !== `pos:${row.index}`;
    if (message?.role === "toolResult" && isResult(message)) {
      row.editable = stable && textOnly(message) && (activeToolCounts.get(message.toolCallId) ?? 0) === 1 && (branchToolCounts.get(message.toolCallId) ?? 0) === 1;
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

function roleFor(message: any): TranscriptRole | null {
  if (isResult(message)) return "toolResult";
  if (message?.role === "user" || message?.role === "assistant") return message.role;
  return null;
}

function textEditMap(structural: StructuralState): Map<string, string> {
  const map = new Map<string, string>();
  for (const edit of structural.textEdits) map.set(edit.id, edit.replacement);
  return map;
}

function currentText(row: Located, edits: Map<string, string>, structuralText: Map<string, string>): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  return structuralText.get(row.entryId) ?? messageParts(row.message).text;
}

function makeEntry(row: Located, scope: TranscriptScope, edits: Map<string, string>, structuralText: Map<string, string>): TranscriptEntry | null {
  const message = row.message;
  const role = roleFor(message);
  if (!role) return null;
  const replacement = isResult(message) ? edits.get(message.toolCallId) : structuralText.get(row.entryId);
  const editable = row.editable && (role === "toolResult" || scope === "full");
  const tool = role === "toolResult" && typeof message.toolName === "string" ? message.toolName : undefined;
  const images = imageCount(message) || undefined;
  const content = message?.content;
  const contentLength = Array.isArray(content) ? content.length : typeof content === "string" ? content.length : -1;
  const cached = message && typeof message === "object" ? projections.get(message) : undefined;
  if (cached && cached.entryId === row.entryId && cached.group === row.group && cached.role === role &&
    cached.editable === editable && cached.scope === scope && cached.replacement === replacement &&
    cached.content === content && cached.contentLength === contentLength && cached.tool === tool && cached.images === images) return cached.entry;
  const entry: TranscriptEntry = {
    id: row.entryId,
    role,
    group: row.group,
    editable,
    text: replacement ?? (isResult(message) ? textOf(message) : messageParts(message).text),
  };
  if (tool !== undefined) entry.tool = tool;
  if (images) entry.images = images;
  if (message && typeof message === "object") {
    projections.set(message, { entryId: row.entryId, group: row.group, role, editable, scope, replacement, content, contentLength, tool, images, entry });
  }
  return entry;
}

function makeNoteEntry(note: StructuralNote): TranscriptEntry {
  const key = `${note.id}\u0000${note.text}`;
  const cached = noteEntries.get(key);
  if (cached) return cached;
  const entry: TranscriptEntry = { id: note.id, role: "note", group: "note", editable: true, text: note.text };
  if (noteEntries.size >= 512) noteEntries.clear();
  noteEntries.set(key, entry);
  return entry;
}

function normalizedNoteId(note: { id?: unknown }, afterId: string | null, text: string, index: number, used: Set<string>): string {
  let id = typeof note.id === "string" && note.id.length ? note.id : `note:${digest(`${afterId ?? ""}\u0000${text}\u0000${index}`).slice(0, 16)}`;
  while (used.has(id)) id = `note:${digest(`${id}\u0000${index}\u0000${used.size}`).slice(0, 16)}`;
  used.add(id);
  return id;
}

// Insert note entries into an already visible entry list. Notes use the id of
// the preceding real entry as their anchor; notes at the start use null.
function placeNotes<T>(base: T[], notes: StructuralNote[], idOf: (value: T) => string, make: (note: StructuralNote) => T): T[] {
  const valid = new Set(base.map(idOf));
  const groups = new Map<string, T[]>();
  for (const item of base) {
    const key = `g:${idOf(item)}`;
    const list = groups.get(key);
    if (list) list.push(item); else groups.set(key, [item]);
  }
  const start: T[] = [];
  const after = new Map<number, T[]>();
  const orphan: T[] = [];
  const ordered: StructuralNote[] = notes.map((note, index) => ({ ...note, id: note.id || `note:${index}` }));
  for (const note of ordered) {
    const item = make(note);
    if (note.afterId === null) { start.push(item); continue; }
    let index = base.findIndex(entry => idOf(entry) === note.afterId);
    if (index < 0 && groups.has(note.afterId)) {
      const group = groups.get(note.afterId)!;
      index = group.length ? base.indexOf(group[group.length - 1]!) : -1;
    }
    if (index < 0 || !valid.has(idOf(base[index]!))) { orphan.push(item); continue; }
    const list = after.get(index);
    if (list) list.push(item); else after.set(index, [item]);
  }
  const out: T[] = [...start];
  base.forEach((item, index) => {
    out.push(item);
    for (const note of after.get(index) ?? []) out.push(note);
  });
  out.push(...orphan);
  return out;
}

function docHash(doc: Pick<TranscriptDoc, "version" | "scope" | "instructions" | "entries">): string {
  return digest(JSON.stringify({ version: doc.version, scope: doc.scope, instructions: doc.instructions, entries: doc.entries }));
}

function transcriptHash(doc: Pick<TranscriptDoc, "version" | "scope" | "instructions" | "entries">): string {
  return docHash(doc);
}

function docPrefix(scope: TranscriptScope, instructions: string): string {
  return `{"version":1,"scope":${JSON.stringify(scope)},"instructions":${JSON.stringify(instructions)},"entries":[`;
}

function entrySerialization(entry: TranscriptEntry): EntrySerialization {
  const cached = serializedEntries.get(entry);
  if (cached && cached.id === entry.id && cached.role === entry.role && cached.group === entry.group &&
    cached.editable === entry.editable && cached.text === entry.text && cached.tool === entry.tool && cached.images === entry.images) return cached;
  const compact = JSON.stringify(entry);
  const pretty = JSON.stringify(entry, null, 2).split("\n").map(line => `    ${line}`).join("\n");
  const record: EntrySerialization = { id: entry.id, role: entry.role, group: entry.group, editable: entry.editable, text: entry.text, tool: entry.tool, images: entry.images, compact, pretty };
  serializedEntries.set(entry, record);
  return record;
}

// SHA-256 over exactly the JSON.stringify shape used by docHash(). The hash
// state is snapshotted after every entry, so an unchanged prefix is hashed
// once and reused when later turns append entries.
function hashEntries(scope: TranscriptScope, instructions: string, entries: TranscriptEntry[], compact: string[], cache?: TranscriptBuildCache): { hash: string; states: Hash[] } {
  const prefix = docPrefix(scope, instructions);
  let start = 0;
  let states: Hash[] = [];
  let h: Hash;
  if (cache && cache.scope === scope && cache.instructions === instructions && Array.isArray(cache.entries) && cache.entries.length > 0 && Array.isArray(cache.states) && cache.states.length > 0) {
    const max = Math.min(cache.entries.length, entries.length);
    while (start < max && cache.entries[start] === entries[start]) start++;
  }
  if (start > 0 && cache && Array.isArray(cache.states) && cache.states.length > start) {
    states = cache.states.slice(0, start + 1);
    h = states[start]!.copy();
  } else {
    start = 0;
    h = createHash("sha256").update(prefix);
    states = [h.copy()];
  }
  for (let index = start; index < entries.length; index++) {
    if (index > 0) h.update(",");
    h.update(compact[index]!);
    states.push(h.copy());
  }
  return { hash: h.copy().update("]}").digest("hex"), states };
}

function transcriptOutput(doc: TranscriptDoc, hash: string, pretty: string[]): string {
  const head = `{\n  "version": ${doc.version},\n  "scope": ${JSON.stringify(doc.scope)},\n  "instructions": ${JSON.stringify(doc.instructions)},\n  "entries": [`;
  const body = pretty.length ? `\n${pretty.join(",\n")}\n  ]` : "]";
  return `${head}${body},\n  "hash": ${JSON.stringify(hash)}\n}\n`;
}

type CacheEditInputs = {
  doc: TranscriptDoc;
  changes: TranscriptChanges;
  model: string | null;
  lastModel: string | null;
  lastRequestAt: number | undefined;
  now: number;
  inputCost?: number | null;
  cacheReadCost?: number | null;
};
type CacheEditDecision = {
  apply: boolean;
  breakEvenCalls: number;
  tailTokens: number;
  removedTokens: number;
  suffixTokens: number;
  cold: boolean;
  ratio: number;
  reason: "cold-cache" | "last-8k" | "break-even" | "deferred";
};
const CACHE_LAST_TOKENS = 8192;
const CACHE_BREAK_EVEN_CALLS = 10;
const CACHE_WARM_MS = 5 * 60 * 1000;
const tokenCount = (text: string | null | undefined): number => typeof text === "string" && text.length ? Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4)) : 0;

// Estimate whether applying an adopted edit now pays for the cache break it
// causes. Formula and thresholds are deliberately simple and local: no
// provider call, billing claim or tokenizer assumption beyond UTF-8/4.
function cacheEditDecision(input: CacheEditInputs): CacheEditDecision {
  const entries = input.doc.entries;
  const indexById = new Map<string, number>();
  const indexByGroup = new Map<string, number[]>();
  const entryById = new Map<string, TranscriptEntry>();
  entries.forEach((entry, index) => {
    indexById.set(entry.id, index);
    entryById.set(entry.id, entry);
    const group = indexByGroup.get(entry.group);
    if (group) group.push(index); else indexByGroup.set(entry.group, [index]);
  });
  const indexes: number[] = [];
  for (const edit of input.changes.toolEdits) {
    const index = indexById.get(edit.id);
    if (index !== undefined) indexes.push(index);
  }
  for (const edit of input.changes.textEdits ?? []) {
    const index = indexById.get(edit.id);
    if (index !== undefined) indexes.push(index);
  }
  for (const group of input.changes.omitGroups) for (const index of indexByGroup.get(group) ?? []) indexes.push(index);
  // Restored content is not in the previous document; treat it as an early
  // change so a warm cache is not broken for a speculative restoration.
  if (input.changes.restoreGroups.length) indexes.push(0);
  if (input.changes.notesChanged) {
    for (const entry of entries) if (entry.role === "note") indexes.push(indexById.get(entry.id)!);
    for (const note of input.changes.notes) {
      if (!note.id || indexById.has(note.id)) continue;
      const anchor = note.afterId === null ? -1 : indexById.get(note.afterId);
      indexes.push(anchor === undefined ? 0 : anchor + 1);
    }
  }
  const earliest = indexes.length ? Math.min(...indexes) : null;
  let tailTokens = 0;
  let suffixTokens = 0;
  if (earliest === null) {
    for (const entry of entries) suffixTokens += tokenCount(entry.text);
  } else {
    for (let index = earliest; index < entries.length; index++) {
      const tokens = tokenCount(entries[index]!.text);
      suffixTokens += tokens;
      if (index > earliest) tailTokens += tokens;
    }
  }

  let removedTokens = 0;
  for (const edit of input.changes.toolEdits) removedTokens += Math.max(0, tokenCount(entryById.get(edit.id)?.text) - tokenCount(edit.replacement));
  for (const edit of input.changes.textEdits ?? []) removedTokens += Math.max(0, tokenCount(entryById.get(edit.id)?.text) - tokenCount(edit.replacement));
  for (const group of input.changes.omitGroups) for (const entry of entries) if (entry.group === group) removedTokens += tokenCount(entry.text);
  if (input.changes.notesChanged) {
    const current = new Map(input.changes.notes.filter(note => note.id).map(note => [note.id!, note.text]));
    for (const entry of entries) if (entry.role === "note") {
      const next = current.get(entry.id);
      if (next === undefined || next !== entry.text) removedTokens += tokenCount(entry.text);
    }
  }

  const inputCost = typeof input.inputCost === "number" && Number.isFinite(input.inputCost) && input.inputCost > 0 ? input.inputCost : null;
  const cacheReadCost = typeof input.cacheReadCost === "number" && Number.isFinite(input.cacheReadCost) && input.cacheReadCost >= 0 ? input.cacheReadCost : null;
  let ratio = inputCost !== null && cacheReadCost !== null ? cacheReadCost / inputCost : 0.1;
  if (!Number.isFinite(ratio) || ratio <= 0) ratio = 0.1;
  const cold = !input.lastModel || !input.model || input.lastModel !== input.model ||
    typeof input.lastRequestAt !== "number" || !Number.isFinite(input.lastRequestAt) ||
    input.now - input.lastRequestAt > CACHE_WARM_MS;
  const breakEvenCalls = removedTokens > 0 ? ((1 - ratio) * tailTokens) / (ratio * removedTokens) : Infinity;
  if (cold) return { apply: true, breakEvenCalls, tailTokens, removedTokens, suffixTokens, cold, ratio, reason: "cold-cache" };
  if (suffixTokens <= CACHE_LAST_TOKENS) return { apply: true, breakEvenCalls, tailTokens, removedTokens, suffixTokens, cold, ratio, reason: "last-8k" };
  if (breakEvenCalls <= CACHE_BREAK_EVEN_CALLS) return { apply: true, breakEvenCalls, tailTokens, removedTokens, suffixTokens, cold, ratio, reason: "break-even" };
  return { apply: false, breakEvenCalls, tailTokens, removedTokens, suffixTokens, cold, ratio, reason: "deferred" };
}

function buildTranscript(messages: any[], branch: readonly any[], edits: Map<string, string>, structural: StructuralState, scope: TranscriptScope, options: TranscriptBuildOptions = {}): TranscriptDoc {
  if (scope !== "safe" && scope !== "full") throw new Error("Transcript scope must be safe or full");
  const cache = options.incremental === false ? undefined : options.cache;
  const state = normalizeStructural(structural);
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const omitted = new Set(state.omitGroups);
  const entries: TranscriptEntry[] = [];
  const usedNoteIds = new Set<string>();
  for (const row of rows) {
    if (omitted.has(row.group)) continue;
    const entry = makeEntry(row, scope, edits, textMap);
    if (entry) entries.push(entry);
  }
  for (const entry of entries) usedNoteIds.add(entry.id);
  const notes = state.notes.map((note, index) => ({ ...note, id: normalizedNoteId(note, note.afterId, note.text, index, usedNoteIds) }));
  const withNotes = placeNotes(entries, notes, entry => entry.id, makeNoteEntry);
  const instructions = scope === "safe"
    ? "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group. Add {role:'note', text:'...'} entries to insert notes. User and assistant text is read-only in safe scope. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it."
    : "Edit text to shorten; set a toolResult text to null to drop it. Delete every entry in a group to omit that group; add its complete entries to restore it. Add {role:'note', text:'...'} entries to insert notes; notes may be moved. User and assistant text may be shortened unless the assistant carries thinking/signature data. Never change ids, roles or real-message order; invalid edits are rejected whole. Edits that would not make a short result shorter are ignored. The hash field is informational; do not update it.";
  const compact = withNotes.map(entry => entrySerialization(entry).compact);
  const pretty = withNotes.map((entry, index) => cache?.entries?.[index] === entry && cache?.pretty?.[index] ? cache.pretty[index] : entrySerialization(entry).pretty);
  const hashed = hashEntries(scope, instructions, withNotes, compact, cache);
  const base: TranscriptDoc = { version: 1, scope, instructions, entries: withNotes, hash: hashed.hash };
  docParts.set(base, { scope, instructions, entries: withNotes, compact, pretty, hash: hashed.hash });
  if (cache) {
    cache.scope = scope;
    cache.instructions = instructions;
    cache.entries = withNotes;
    cache.compact = compact;
    cache.pretty = pretty;
    cache.states = hashed.states;
    cache.hash = hashed.hash;
  }

  // Keep the complete branch group manifest (including groups omitted from the
  // visible document) available to the in-memory parent for safe restoration.
  const manifest = new Map<string, TranscriptEntry[]>();
  const branchMessages = branchMessageList(branch);
  for (const row of locateMessages(branchMessages, branch)) {
    const entry = makeEntry(row, scope, edits, textMap);
    if (!entry) continue;
    const list = manifest.get(entry.group);
    if (list) list.push(entry); else manifest.set(entry.group, [entry]);
  }
  Object.defineProperty(base, KNOWN_GROUPS, { value: manifest, enumerable: false, configurable: true });
  return base;
}

function writeTranscriptFile(path: string, doc: TranscriptDoc, opts?: { previousHash?: string }): string {
  if (typeof path !== "string" || !path.length) throw new Error("A transcript path is required");
  if (!doc || doc.version !== TRANSCRIPT_VERSION || (doc.scope !== "safe" && doc.scope !== "full") || !Array.isArray(doc.entries)) throw new Error("Invalid transcript document");
  // A built document carries its per-entry serialization. Reuse it only while
  // the exact entries array, hash and envelope are unchanged.
  const parts = docParts.get(doc);
  let hash: string;
  let pretty: string[];
  if (parts && doc.hash === parts.hash && parts.scope === doc.scope && parts.instructions === doc.instructions && parts.entries === doc.entries && parts.entries.length === doc.entries.length) {
    hash = parts.hash;
    pretty = parts.pretty;
  } else {
    const compact = doc.entries.map(entry => entrySerialization(entry).compact);
    hash = digest(`${docPrefix(doc.scope, doc.instructions)}${compact.join(",")}]}`);
    pretty = doc.entries.map(entry => entrySerialization(entry).pretty);
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  let exists = false;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing to write a transcript through a non-regular path");
    exists = true;
  } catch (e: unknown) {
    // Node fs errors carry a string `code`; anything else is a real failure.
    if ((e as { code?: string } | null)?.code !== "ENOENT") throw e;
  }
  // Skip an unchanged rewrite from the caller's in-memory hash; never re-read
  // and hash the previous file. The lstat check above still refuses symlinks.
  if (exists && opts?.previousHash !== undefined && opts.previousHash === hash) return hash;
  const output = transcriptOutput(doc, hash, pretty);
  if (byteSize(output) > MAX_TRANSCRIPT_FILE_BYTES) throw new Error("Transcript exceeds the 32 MiB limit");
  const temp = join(dir, `.transcript-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, output, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    try { unlinkSync(temp); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
  }
  return hash;
}

function rejected(reason: string): TranscriptChanges {
  return { status: "rejected", reason, toolEdits: [], omitGroups: [], restoreGroups: [], notes: [], textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false };
}

function validId(value: any): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\u0000\r\n]/.test(value);
}

function noteAnchors(entries: readonly any[]): { notes: TranscriptNoteChange[]; ids: string[]; byId: Map<string, TranscriptNoteChange & { id: string }> } {
  const notes: TranscriptNoteChange[] = [];
  const ids: string[] = [];
  const byId = new Map<string, TranscriptNoteChange & { id: string }>();
  let lastReal: string | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.role === "note") {
      const id = typeof entry.id === "string" ? entry.id : "";
      const note = { ...(id ? { id } : {}), afterId: lastReal, text: typeof entry.text === "string" ? entry.text : "" };
      notes.push(note);
      if (id) { ids.push(id); byId.set(id, note as TranscriptNoteChange & { id: string }); }
    } else if (validId(entry.id)) {
      lastReal = entry.id;
    }
  }
  return { notes, ids, byId };
}

function groupManifest(doc: any): Map<string, TranscriptEntry[]> | null {
  const manifest = doc?.[KNOWN_GROUPS];
  return manifest instanceof Map ? manifest : null;
}

function groupShapeRestorable(entries: TranscriptEntry[], group: string): string | null {
  if (!entries.length || !group.startsWith("g:")) return "restored group has no stable owner";
  const ownerId = group.slice(2);
  const ownerIndex = entries.findIndex(entry => entry.id === ownerId);
  if (ownerIndex < 0) return "restored group is missing its owner entry";
  const owner = entries[ownerIndex]!;
  if (ownerIndex !== 0) return "restored group owner must precede its results";
  if (owner.role === "assistant") {
    for (const entry of entries.slice(1)) {
      if (entry.role !== "toolResult" || typeof entry.tool !== "string" || !entry.tool.length) return "restored assistant group contains a fabricated or incomplete result";
    }
    return null;
  }
  if (entries.length !== 1) return "only an assistant tool-call group can contain result entries";
  if (owner.role !== "user" && owner.role !== "toolResult") return "restored group has an invalid owner role";
  return null;
}

function readTranscriptChanges(path: string, lastDoc: TranscriptDoc, scope: TranscriptScope): TranscriptChanges {
  if (scope !== "safe" && scope !== "full") return rejected("Transcript scope must be safe or full.");
  if (!lastDoc || lastDoc.version !== TRANSCRIPT_VERSION || !Array.isArray(lastDoc.entries)) return rejected("The previous transcript document is invalid.");
  if (lastDoc.scope !== scope) return rejected(`Transcript scope changed: previous document is ${String(lastDoc.scope)}, requested ${scope}. Rebuild the transcript.`);
  let stat;
  try { stat = lstatSync(path); } catch (e: any) {
    return rejected(e?.code === "ENOENT" ? "The transcript file no longer exists." : `Cannot inspect the transcript file: ${String(e?.message ?? e)}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return rejected("Expected a regular transcript file, not a symlink or directory.");
  if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let raw: string;
  try { raw = readFileSync(path, "utf8").replace(/^\uFEFF/, ""); } catch (e: any) { return rejected(`Cannot read the transcript file: ${String(e?.message ?? e)}`); }
  if (byteSize(raw) > MAX_TRANSCRIPT_FILE_BYTES) return rejected("Transcript exceeds the 32 MiB limit.");
  let doc: any;
  try { doc = JSON.parse(raw); } catch (e: any) { return rejected(`Invalid transcript JSON: ${String(e?.message ?? e)}`); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return rejected("Transcript must be a JSON object.");
  if (doc.version !== TRANSCRIPT_VERSION) return rejected(`Unsupported transcript version: ${String(doc.version)}.`);
  if ((doc.scope !== "safe" && doc.scope !== "full") || doc.scope !== scope) return rejected(`Transcript scope mismatch: expected ${scope}, found ${String(doc.scope)}.`);
  if (typeof doc.instructions !== "string" || !Array.isArray(doc.entries)) return rejected("Transcript instructions or entries are missing.");
  if (doc.entries.length > MAX_ENTRIES) return rejected("Transcript contains too many entries.");

  // Compare the semantic content hash, never the stored hash alone: a user
  // editing this JSON by hand normally leaves the snapshot hash untouched.
  if (typeof lastDoc.hash === "string" && docHash(doc as TranscriptDoc) === lastDoc.hash) {
    return { status: "unchanged", toolEdits: [], omitGroups: [], restoreGroups: [], notes: noteAnchors(lastDoc.entries as any).notes, textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false };
  }

  const lastById = new Map<string, TranscriptEntry>();
  const lastGroups = new Map<string, TranscriptEntry[]>();
  const lastOrder: string[] = [];
  const lastNotes = noteAnchors(lastDoc.entries as any);
  for (const entry of lastDoc.entries) {
    if (!entry || typeof entry !== "object" || !validId(entry.id)) return rejected("The previous transcript has an invalid entry id.");
    if (entry.role === "note") continue;
    if (entry.role !== "user" && entry.role !== "assistant" && entry.role !== "toolResult") return rejected("The previous transcript has an invalid role.");
    if (lastById.has(entry.id)) return rejected(`The previous transcript has a duplicate id: ${entry.id}.`);
    lastById.set(entry.id, entry);
    lastOrder.push(entry.id);
    if (typeof entry.group !== "string" || !entry.group.length) return rejected(`The previous transcript entry ${entry.id} has no group.`);
    const group = lastGroups.get(entry.group);
    if (group) group.push(entry); else lastGroups.set(entry.group, [entry]);
  }

  const incoming: TranscriptEntry[] = [];
  const incomingById = new Map<string, TranscriptEntry>();
  const incomingGroups = new Map<string, TranscriptEntry[]>();
  const usedNoteIds = new Set(lastNotes.ids);
  const noteOrder: { id: string; afterId: string | null; text: string }[] = [];
  let lastReal: string | null = null;
  for (let index = 0; index < doc.entries.length; index++) {
    const rawEntry = doc.entries[index];
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return rejected(`Entry ${index + 1} is not an object.`);
    const role = rawEntry.role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "note") return rejected(`Entry ${index + 1} has an invalid role.`);
    if (role === "note") {
      if (typeof rawEntry.text !== "string" || !rawEntry.text.length) return rejected(`Note entry ${index + 1} requires non-empty text.`);
      if (rawEntry.id !== undefined && !validId(rawEntry.id)) return rejected(`Note entry ${index + 1} has an invalid id.`);
      const id = rawEntry.id ? rawEntry.id : `note:${digest(`${lastReal ?? ""}\u0000${rawEntry.text}\u0000${index}`).slice(0, 16)}`;
      if (usedNoteIds.has(id) && !lastNotes.byId.has(id)) return rejected(`Note entry ${index + 1} reuses an id.`);
      usedNoteIds.add(id);
      noteOrder.push({ id, afterId: lastReal, text: rawEntry.text });
      continue;
    }
    if (!validId(rawEntry.id)) return rejected(`Entry ${index + 1} requires a stable id.`);
    if (rawEntry.text !== null && typeof rawEntry.text !== "string") return rejected(`Entry ${rawEntry.id} text must be a string or null.`);
    if (typeof rawEntry.group !== "string" || !rawEntry.group.length) return rejected(`Entry ${rawEntry.id} requires a group.`);
    if (rawEntry.role === "toolResult" && rawEntry.tool !== undefined && typeof rawEntry.tool !== "string") return rejected(`Tool result ${rawEntry.id} has an invalid tool name.`);
    if (incomingById.has(rawEntry.id)) return rejected(`Transcript has a duplicate id: ${rawEntry.id}.`);
    const previous = lastById.get(rawEntry.id);
    if (previous) {
      if (previous.role !== role) return rejected(`Entry ${rawEntry.id} changed role from ${previous.role} to ${role}.`);
      if (previous.group !== rawEntry.group) return rejected(`Entry ${rawEntry.id} changed group.`);
      if (previous.role === "toolResult" && previous.tool !== rawEntry.tool) return rejected(`Tool result ${rawEntry.id} changed its tool metadata.`);
    }
    const entry: TranscriptEntry = {
      id: rawEntry.id,
      role,
      group: rawEntry.group,
      editable: rawEntry.editable === true,
      text: rawEntry.text,
    };
    if (role === "toolResult") entry.tool = rawEntry.tool;
    if (typeof rawEntry.images === "number" && Number.isFinite(rawEntry.images) && rawEntry.images >= 0) entry.images = rawEntry.images;
    incoming.push(entry);
    incomingById.set(entry.id, entry);
    let group = incomingGroups.get(entry.group);
    if (!group) { group = []; incomingGroups.set(entry.group, group); }
    group.push(entry);
    lastReal = entry.id;
  }
  for (const note of noteOrder) {
    if (incomingById.has(note.id) || lastById.has(note.id)) return rejected(`Note id ${note.id} collides with a real message id.`);
  }


  // Every real group must be either untouched, removed whole, or restored whole.
  const omitGroups: string[] = [];
  for (const [group, previousEntries] of lastGroups) {
    const present = incomingGroups.get(group) ?? [];
    if (present.length === 0) { omitGroups.push(group); continue; }
    const previousIds = previousEntries.map(e => e.id);
    const presentIds = present.map(e => e.id);
    if (presentIds.length !== previousIds.length || presentIds.some(id => !previousEntries.some(e => e.id === id)) ||
      previousIds.some(id => !presentIds.includes(id))) {
      if (presentIds.some(id => !previousEntries.some(e => e.id === id))) return rejected(`Group ${group} gained fabricated or unknown entries; only a complete group can be restored.`);
      return rejected(`Group ${group} was partially deleted; delete every entry in the group to omit it.`);
    }
    if (presentIds.join("\u0000") !== previousIds.join("\u0000")) return rejected(`Real messages in group ${group} were reordered.`);
  }

  const manifest = groupManifest(lastDoc);
  const restoreGroups: string[] = [];
  for (const [group, entries] of incomingGroups) {
    if (lastGroups.has(group)) continue;
    const expected = manifest?.get(group);
    if (expected) {
      if (expected.length !== entries.length) return rejected(`Restored group ${group} is incomplete.`);
      for (let i = 0; i < entries.length; i++) {
        const want = expected[i]!, got = entries[i]!;
        if (want.id !== got.id || want.role !== got.role || want.group !== got.group || want.tool !== got.tool || want.text !== got.text || (want.images ?? 0) !== (got.images ?? 0)) {
          return rejected(`Restored group ${group} does not match the recorded group.`);
        }
      }
    } else {
      // A built document carries the complete branch manifest. Anything not in
      // it is a fabricated id/group, not a restoration.
      if (manifest) return rejected(`Unknown id or group ${group}; fabricated entries are not accepted.`);
      const reason = groupShapeRestorable(entries, group);
      if (reason) return rejected(`Cannot restore group ${group}: ${reason}.`);
    }
    restoreGroups.push(group);
  }

  // Existing real messages keep their relative order, even when unrelated
  // groups are omitted or restored.
  const common = incoming.filter(entry => lastById.has(entry.id)).map(entry => entry.id);
  const commonSet = new Set(common);
  const expectedOrder = lastOrder.filter(id => commonSet.has(id));
  if (common.join("\u0000") !== expectedOrder.join("\u0000")) return rejected("Real messages were reordered; only notes may move.");

  const toolEdits: TranscriptToolEdit[] = [];
  const textEdits: TranscriptTextEdit[] = [];
  const assistantEdits: TranscriptTextEdit[] = [];
  const notesChanged = (() => {
    if (noteOrder.length !== lastNotes.notes.length) return true;
    for (let i = 0; i < noteOrder.length; i++) {
      const before = lastNotes.notes[i]!, after = noteOrder[i]!;
      if ((before.id ?? "") !== after.id || before.afterId !== after.afterId || before.text !== after.text) return true;
    }
    return false;
  })();
  const noteDrops = lastNotes.ids.filter(id => !noteOrder.some(note => note.id === id));
  // Safe scope permits adding, editing and deleting notes. Only moving an
  // existing note to another anchor needs full scope.
  // Reject note movement in safe scope, while allowing new notes anywhere.
  if (scope === "safe") {
    const previousOrder = lastNotes.notes.filter(note => note.id).map(note => ({ id: note.id!, afterId: note.afterId }));
    const incomingExisting = noteOrder.filter(note => lastNotes.byId.has(note.id)).map(note => ({ id: note.id, afterId: note.afterId }));
    for (const note of incomingExisting) {
      const before = previousOrder.find(item => item.id === note.id);
      if (before && before.afterId !== note.afterId) return rejected(`Moving note ${note.id} requires full scope.`);
    }
    const beforeAnchors = new Map<string, string[]>();
    for (const note of previousOrder) {
      const key = note.afterId ?? "";
      const list = beforeAnchors.get(key) ?? [];
      list.push(note.id); beforeAnchors.set(key, list);
    }
    for (const [anchor, ids] of beforeAnchors) {
      const present = incomingExisting.filter(note => (note.afterId ?? "") === anchor).map(note => note.id);
      const expected = ids.filter(id => present.includes(id));
      if (present.join("\u0000") !== expected.join("\u0000")) return rejected("Moving note entries requires full scope.");
    }
  }

  const ignored: string[] = [];
  const seenToolEdits = new Set<string>();
  const seenTextEdits = new Set<string>();
  for (const entry of incoming) {
    const before = lastById.get(entry.id);
    if (!before) continue; // whole restored group entries are checked above
    if (entry.text === before.text) continue;
    if (before.role === "toolResult") {
      if (before.editable !== true) return rejected(`Tool result ${entry.id} is not editable.`);
      const replacement = toolReplacement(entry.id, entry.text, before.text);
      if (typeof replacement !== "string") { ignored.push(replacement.reason); continue; }
      if (replacement !== before.text && !seenToolEdits.has(entry.id)) { seenToolEdits.add(entry.id); toolEdits.push({ id: entry.id, replacement }); }
      continue;
    }
    if (before.role === "note") continue;
    if (scope === "safe") return rejected(`${before.role === "user" ? "User messages" : "Assistant text"} are read-only in safe scope.`);
    if (entry.text === null) return rejected(`Entry ${entry.id} cannot be dropped with null text; use group omission.`);
    if (before.editable !== true) return rejected(`Entry ${entry.id} is not editable${before.role === "assistant" ? " (it carries thinking/signature data or lacks a stable id)" : ""}.`);
    if (entry.text.length >= before.text!.length) return rejected(`Entry ${entry.id} must be shortened, not lengthened or kept at the same size.`);
    if (!seenTextEdits.has(entry.id)) {
      seenTextEdits.add(entry.id);
      const edit = { id: entry.id, replacement: entry.text };
      textEdits.push(edit);
      if (before.role === "assistant") assistantEdits.push(edit);
    }
  }

  const changed = toolEdits.length > 0 || omitGroups.length > 0 || restoreGroups.length > 0 || notesChanged || textEdits.length > 0;
  const skipped = ignored.length ? { ignored } : {};
  if (!changed) return { status: "unchanged", toolEdits: [], omitGroups: [], restoreGroups: [], notes: noteOrder, textEdits: [], assistantEdits: [], noteDrops: [], notesChanged: false, ...skipped };
  return { status: "changed", toolEdits, omitGroups, restoreGroups, notes: noteOrder, textEdits, assistantEdits, noteDrops, notesChanged, ...skipped };
}

function toolReplacement(id: string, next: string | null, previous: string): string | { reason: string } {
  const marker = markerFor(id);
  if (next === null) {
    if (marker.length >= previous.length) return { reason: `Dropping result ${id} would not shorten its visible text.` };
    return marker;
  }
  let summary = next;
  if (summary.startsWith(marker)) summary = summary.slice(marker.length).replace(/^\r?\n/, "");
  summary = summary.trim();
  const replacement = summary ? `${marker}\n${summary}` : marker;
  if (replacement.length >= previous.length) return { reason: `Result ${id} must be shortened, not lengthened or kept at the same size.` };
  return replacement;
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
      if (!placed) { content.push({ ...block, text }); placed = true; }
    } else content.push(block);
  }
  if (!placed) content.unshift({ type: "text", text });
  return cloneMessage(message, content);
}

function readStructural(branch: readonly any[]): StructuralState {
  const omitted = new Set<string>();
  const restored = new Set<string>();
  const notes: StructuralNote[] = [];
  const textEdits = new Map<string, string>();
  const usedNoteIds = new Set<string>();
  let noteCounter = 0;
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== TRANSCRIPT_ENTRY || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as any;
    if (Array.isArray(data.omitGroups)) for (const group of data.omitGroups) if (typeof group === "string" && group.length) { omitted.add(group); restored.delete(group); }
    if (Array.isArray(data.restoreGroups)) for (const group of data.restoreGroups) if (typeof group === "string" && group.length) { omitted.delete(group); restored.add(group); }
    if (Array.isArray(data.notes)) {
      for (const raw of data.notes) {
        if (!raw || typeof raw !== "object") continue;
        const text = raw.text;
        let id = typeof raw.id === "string" && raw.id.length ? raw.id : "";
        if (text === null) {
          if (id) {
            const index = notes.findIndex(note => note.id === id);
            if (index >= 0) notes.splice(index, 1);
            usedNoteIds.delete(id);
          }
          continue;
        }
        if (typeof text !== "string" || !text.length) continue;
        const afterId = raw.afterId === undefined ? null : raw.afterId;
        if (afterId !== null && (typeof afterId !== "string" || !afterId.length)) continue;
        if (!id) {
          do { id = `note:${digest(`${afterId ?? ""}\u0000${text}\u0000${noteCounter++}`).slice(0, 16)}`; } while (usedNoteIds.has(id));
        }
        const note = { id, afterId: afterId as string | null, text };
        const index = notes.findIndex(existing => existing.id === id);
        if (index >= 0) notes[index] = note; else notes.push(note);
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

function applyStructural(messages: any[], branch: readonly any[], structural: StructuralState): any[] {
  const state = normalizeStructural(structural);
  const restored = new Set(state.restoreGroups);
  const omitted = new Set(state.omitGroups.filter(group => !restored.has(group)));
  const textMap = textEditMap(state);
  const rows = locateMessages(messages, branch);
  const kept = rows.filter(row => !omitted.has(row.group));

  let changed = kept.length !== rows.length;
  const output: { row: Located; message: any }[] = [];
  for (const row of kept) {
    let message = row.message;
    const replacement = textMap.get(row.entryId);
    if (replacement !== undefined && (message?.role === "user" || message?.role === "assistant") && replacement !== currentText(row, new Map(), new Map())) {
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
    if (note.afterId === null) { start.push(note); continue; }
    let index = lastIndex.get(note.afterId);
    if (index === undefined) {
      const grouped = output.filter(item => item.row.group === note.afterId);
      if (grouped.length) index = output.indexOf(grouped[grouped.length - 1]!);
    }
    if (index === undefined) { orphan.push(note); continue; }
    const list = after.get(index);
    if (list) list.push(note); else after.set(index, [note]);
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

type BranchFacts = {
  structural: StructuralState;
  rows: Located[];
  byId: Map<string, Located>;
  byGroup: Map<string, Located[]>;
  byTool: Map<string, Located[]>;
};

function branchFacts(branch: readonly any[], edits: Map<string, string>): BranchFacts {
  const structural = readStructural(branch);
  const messages = branchMessageList(branch);
  const rows = locateMessages(messages, branch);
  const byId = new Map<string, Located>();
  const byGroup = new Map<string, Located[]>();
  const byTool = new Map<string, Located[]>();
  for (const row of rows) {
    if (row.realId && !byId.has(row.realId)) byId.set(row.realId, row);
    const group = byGroup.get(row.group) ?? [];
    group.push(row); byGroup.set(row.group, group);
    if (isResult(row.message)) {
      const list = byTool.get(row.message.toolCallId) ?? [];
      list.push(row); byTool.set(row.message.toolCallId, list);
    }
  }
  return { structural, rows, byId, byGroup, byTool };
}

function visibleAt(row: Located, edits: Map<string, string>, structural: StructuralState): string {
  if (isResult(row.message)) return edits.get(row.message.toolCallId) ?? textOf(row.message);
  const edit = structural.textEdits.find(item => item.id === row.entryId);
  return edit?.replacement ?? messageParts(row.message).text;
}

function statMatches(path: string, expected: { size: number; mtimeMs: number }): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === expected.size && Math.abs(stat.mtimeMs - expected.mtimeMs) < 1;
  } catch {
    return false;
  }
}
function adoptTranscript(opts: { path: string; lastDoc: TranscriptDoc; scope: TranscriptScope; branch: readonly unknown[]; edits: Map<string, string>; writtenStat?: { size: number; mtimeMs: number } }): AdoptResult {
  const { path, lastDoc, scope, branch, edits, writtenStat } = opts;
  // Stat fast path: when size and mtimeMs still match the plugin's own last
  // write, the file is exactly that write; skip read+parse+hash.
  if (writtenStat && statMatches(path, writtenStat)) return { status: "unchanged", journal: [] };
  const changes = readTranscriptChanges(path, lastDoc, scope);
  const skipped = changes.ignored?.length ? { ignored: changes.ignored } : {};
  if (changes.status !== "changed") return { status: changes.status, ...(changes.reason ? { reason: changes.reason } : {}), ...skipped, journal: [] };

  const facts = branchFacts(branch, edits);
  const lastById = new Map<string, TranscriptEntry>();
  for (const entry of lastDoc.entries) if (entry.role !== "note") lastById.set(entry.id, entry);

  for (const edit of changes.toolEdits) {
    const rows = (facts.byTool.get(edit.id) ?? []).filter(row => isResult(row.message));
    if (rows.length !== 1) return { status: "rejected", reason: `Tool result ${edit.id} is missing or ambiguous on the current branch.`, journal: [] };
    const row = rows[0]!;
    if (!textOnly(row.message)) return { status: "rejected", reason: `Tool result ${edit.id} is not text-only.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.role !== "toolResult") return { status: "rejected", reason: `Tool result ${edit.id} is not present in the previous transcript.`, journal: [] };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text) return { status: "rejected", reason: `Tool result ${edit.id} changed since the transcript was built; rebuild it.`, journal: [] };
    if (edit.replacement !== null) {
      const marker = markerFor(edit.id);
      const journalCompatible = edit.replacement === marker || edit.replacement.startsWith(`${marker}\n`);
      if (!journalCompatible || edit.replacement.length >= current.length) return { status: "rejected", reason: `Tool result ${edit.id} does not have a shorter marker-prefixed replacement.`, journal: [] };
    }
  }

  for (const edit of changes.textEdits ?? []) {
    const row = facts.byId.get(edit.id);
    if (!row) return { status: "rejected", reason: `Entry ${edit.id} is missing or ambiguous on the current branch.`, journal: [] };
    const role = roleFor(row.message);
    if (role !== "user" && role !== "assistant") return { status: "rejected", reason: `Entry ${edit.id} is not a user or assistant message.`, journal: [] };
    if (role === "assistant" && protectedAssistant(row.message)) return { status: "rejected", reason: `Assistant entry ${edit.id} carries thinking/signature data.`, journal: [] };
    const before = lastById.get(edit.id);
    if (!before || before.text === null || edit.replacement.length >= before.text.length) return { status: "rejected", reason: `Entry ${edit.id} must be shortened.`, journal: [] };
    const current = visibleAt(row, edits, facts.structural);
    if (current !== before.text) return { status: "rejected", reason: `Entry ${edit.id} changed since the transcript was built; rebuild it.`, journal: [] };
  }

  for (const group of changes.omitGroups) {
    if (!facts.byGroup.has(group) && !lastDoc.entries.some(entry => entry.group === group)) return { status: "rejected", reason: `Unknown group ${group}.`, journal: [] };
  }
  for (const group of changes.restoreGroups) {
    const rows = facts.byGroup.get(group);
    if (!rows?.length) return { status: "rejected", reason: `Cannot restore group ${group}: it is no longer on the current branch.`, journal: [] };
  }

  const knownAnchors = new Set<string>();
  for (const row of facts.rows) { knownAnchors.add(row.entryId); knownAnchors.add(row.group); }
  if (lastDoc.entries.some(entry => entry.role === "note" && entry.id)) for (const entry of lastDoc.entries) if (entry.role === "note") knownAnchors.add(entry.id);
  for (const note of changes.notes) {
    if (note.afterId !== null && !knownAnchors.has(note.afterId)) return { status: "rejected", reason: `Note anchor ${note.afterId} is not on the current branch.`, journal: [] };
  }

  const journal: TranscriptJournalEntry[] = [];
  if (changes.toolEdits.length) {
    journal.push({ entryType: BATCH_ENTRY, payload: { edits: changes.toolEdits.map(({ id, replacement }): Edit => ({ id, replacement })) } });
  }
  const payload: Record<string, unknown> = {};
  if (changes.omitGroups.length) payload.omitGroups = changes.omitGroups;
  if (changes.restoreGroups.length) payload.restoreGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    const notes: Record<string, unknown>[] = changes.notes.map(note => ({ ...(note.id ? { id: note.id } : {}), afterId: note.afterId, text: note.text }));
    for (const id of changes.noteDrops ?? []) notes.push({ id, afterId: null, text: null });
    payload.notes = notes;
  }
  if (changes.textEdits?.length) payload.textEdits = changes.textEdits;
  if (Object.keys(payload).length) journal.push({ entryType: TRANSCRIPT_ENTRY, payload });
  if (!journal.length) return { status: "unchanged", ...skipped, journal };

  // The inverse restores the exact visible state before this adoption. Note
  // changes drop every current note and re-add the previous ordered set.
  const revert: TranscriptJournalEntry[] = [];
  if (changes.toolEdits.length) {
    const edits: Edit[] = changes.toolEdits.map(({ id }) => {
      const before = lastById.get(id);
      const marker = markerFor(id);
      const replacement = typeof before?.text === "string" && (before.text === marker || before.text.startsWith(`${marker}\n`)) ? before.text : null;
      return { id, replacement };
    });
    revert.push({ entryType: BATCH_ENTRY, payload: { edits } });
  }
  const undo: Record<string, unknown> = {};
  if (changes.omitGroups.length) undo.restoreGroups = changes.omitGroups;
  if (changes.restoreGroups.length) undo.omitGroups = changes.restoreGroups;
  if (changes.notesChanged) {
    const notes: Record<string, unknown>[] = [];
    for (const note of changes.notes) if (note.id) notes.push({ id: note.id, afterId: null, text: null });
    for (const note of facts.structural.notes) notes.push({ id: note.id, afterId: note.afterId, text: note.text });
    undo.notes = notes;
  }
  if (changes.textEdits?.length) {
    undo.textEdits = changes.textEdits.map(edit => {
      const previous = facts.structural.textEdits.find(item => item.id === edit.id);
      return { id: edit.id, replacement: previous ? previous.replacement : null };
    });
  }
  if (Object.keys(undo).length) revert.push({ entryType: TRANSCRIPT_ENTRY, payload: undo });
  return { status: "changed", ...skipped, journal, changes, revert };
}

// ---- resources.ts ----


function usageFrom(branch: readonly any[]) {
  const total = { calls:0, reportedCalls:0, partialCalls:0, unknownCalls:0, input:0, output:0, cacheRead:0, cacheWrite:0, reportedCostUSD:0 };
  const coverage = {input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0};
  for (const e of branch) {
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    total.calls++;
    const {quality,usage} = normalizeUsage(e.message.usage);
    if (quality === "reported") total.reportedCalls++;
    else if (quality === "partial") total.partialCalls++;
    else total.unknownCalls++;
    if (!usage || quality === "zero-or-unreported" || quality === "missing") continue;
    for (const k of ["input","output","cacheRead","cacheWrite","reportedCostUSD"] as const) {
      if (usage[k] !== null) { total[k] += usage[k]!; coverage[k]++; }
    }
  }
  return {...total,
    input:coverage.input?total.input:null, output:coverage.output?total.output:null,
    cacheRead:coverage.cacheRead?total.cacheRead:null, cacheWrite:coverage.cacheWrite?total.cacheWrite:null,
    reportedCostUSD:coverage.reportedCostUSD?total.reportedCostUSD:null, coverage,
    scope:"Sum of available recorded values only. Unknown and missing calls are excluded; not total actual spend."};
}

// Read only OMP's indexed session ledger. This is a different scope from
// usageFrom(branch): never add the two. The host includes completed task
// aggregates in cost; subtract that subset to report own/auxiliary cost.
// The live subagent tree, unreported provider calls and external billing are
// not available from this facade. Do not recursively sum task details.
function resourceLedger(ctx:any) {
  const unavailable=(reason:string)=>({status:"unavailable",reason,coverage:"unknown",scope:"Native indexed session entries only; not a billing ledger."});
  try {
    if(typeof ctx.sessionManager?.getUsageStatistics!=="function") return unavailable("Host does not expose getUsageStatistics");
    const raw=ctx.sessionManager.getUsageStatistics();
    if(!raw||typeof raw!=="object") return unavailable("No native usage snapshot");
    const recordedCost=finite(raw.cost), taskCost=finite(raw.subagentCost);
    // Permit only negligible floating-point error, never invent a split.
    const tolerance=recordedCost===null?0:Math.max(1e-12,recordedCost*1e-12);
    const split=recordedCost!==null&&taskCost!==null&&taskCost<=recordedCost+tolerance;
    const own=split?Math.max(0,recordedCost!-taskCost!):null;
    const tokens={input:finite(raw.input),output:finite(raw.output),cacheRead:finite(raw.cacheRead),cacheWrite:finite(raw.cacheWrite),total:finite(raw.totalTokens)};
    const orchestration={input:finite(raw.orchestrationInput),output:finite(raw.orchestrationOutput),cacheRead:finite(raw.orchestrationCacheRead)};
    const denominator=tokens.input!==null&&tokens.cacheRead!==null&&tokens.cacheWrite!==null?tokens.input+tokens.cacheRead+tokens.cacheWrite:null;
    const cachedInputShare=denominator!==null&&Number.isFinite(denominator)&&denominator>0?tokens.cacheRead!/denominator:null;
    const status=recordedCost===null||!split||Object.values(tokens).some(v=>v===null)?"partial":Object.values(tokens).every(v=>v===0)&&recordedCost===0?"zero-or-unreported":"recorded";
    return {status,coverage:"incomplete-or-unknown",scope:"All entries indexed by the current session manager (not just active branch); includes assistant/model_usage and persisted task aggregate usage. In-flight or unpersisted subagents and auxiliary work can be absent; inherited entries depend on native fork accounting.",
      recordedUSD:{total:recordedCost,ownAndAuxiliary:own,taskResults:split?taskCost:null},
      recordedTokens:tokens,orchestrationTokens:orchestration,recordedCachedInputShare:cachedInputShare,
      recordedPremiumRequests:finite(raw.premiumRequests),ownAIU:{nano:finite(raw.aiuNano),unknownCalls:finite(raw.aiuUnknownCalls)},
      note:"Native counters, not actual billing or a complete tree total. Zero can mean no recorded usage, missing telemetry or zero catalog cost. Task result cost is already included in total; do not add again. Do not add branch usage, live samples, orchestration tokens or AI credits to these totals. Cache share is cacheRead/(input+cacheRead+cacheWrite), not a provider cache-hit guarantee."};
  } catch {return unavailable("Native usage snapshot failed");}
}
// On-demand alternative ledger: count call records, NEVER copied task aggregates.
// Only link task child journals whose persisted parentToolCallId belongs to a
// task call in the root or an already linked child. No global session scan.
const TREE_FILE_LIMIT=128, TREE_FILE_BYTES=8*1024*1024, TREE_TOTAL_BYTES=32*1024*1024;
function treeResources(ctx:any, signal?:AbortSignal, childOffset=0) {
  const unavailable=(reason:string)=>({status:"unavailable",coverage:"unknown",reason,note:"Separate call-record view; do not add to resources or usage."});
  try {
    if(ctx.agent?.kind!=="main")return unavailable("Main agent only");
    const sm=ctx.sessionManager;
    const rootFile=sm?.getSessionFile?.(), rootHeader=sm?.getHeader?.(), rootEntries=sm?.getEntries?.();
    if(typeof rootFile!=="string"||!isAbsolute(rootFile)||!rootFile.endsWith(".jsonl")||rootHeader?.type!=="session"||typeof rootHeader.id!=="string"||rootHeader.id!==sm.getSessionId()||!Array.isArray(rootEntries))return unavailable("Persisted root session and indexed entries required");
    if(signal?.aborted)return unavailable("Cancelled");
    const rootDir=rootFile.slice(0,-6);
    const stats={filesExamined:0,bytesRead:0,linkedSessions:0,unlinkedJournals:0,skippedFiles:0,duplicateSessions:0,invalidRecords:0,limitsReached:false,titleSlots:0,taskForkHeaders:0,rejectedHeader:0,rejectedTitleSlot:0,rejectedFork:0,missingParentLink:0,conflictingParentLink:0,unmatchedParentLink:0};
    const sum=()=>({calls:0,reportedCalls:0,partialCalls:0,unknownCalls:0,known:{input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0},fields:{input:0,output:0,cacheRead:0,cacheWrite:0,reportedCostUSD:0}});
    type Sum=ReturnType<typeof sum>;
    const own=sum(),children=sum(), taskIds=new Set<string>(),linkedTaskIds=new Set<string>(), sessions=new Set<string>([rootHeader.id]);
    const taskOwners=new Map<string,Set<string>>();
    const childRecords:{sessionId:string;parentTaskCallId:string;parentSessionId:string|null;usage:Sum}[]=[];
    function recordTask(id:string,owner:string){taskIds.add(id);const owners=taskOwners.get(id)??new Set<string>();owners.add(owner);taskOwners.set(id,owners);}
    const fields=["input","output","cacheRead","cacheWrite","reportedCostUSD"] as const;
    const afterInherited=(header:any,entries:any[])=>{
      if(header.inheritedThroughEntryId===undefined)return entries;
      if(typeof header.inheritedThroughEntryId!=="string")return null;
      const at=entries.findIndex(e=>e?.id===header.inheritedThroughEntryId);
      return at<0?null:entries.slice(at+1);
    };
    function accumulate(entries:any[],target:Sum,owner:string) {
      const seen=new Set<string>();
      for(const e of entries) {
        if(!e||typeof e.id!=="string") {if(e?.type==="model_usage"||e?.type==="message"&&e.message?.role==="assistant")stats.invalidRecords++;continue;}
        if(seen.has(e.id)){stats.invalidRecords++;continue;}seen.add(e.id);
        const m=e.type==="message"?e.message:undefined;
        if(m?.role==="assistant"&&Array.isArray(m.content))for(const c of m.content)if(c?.type==="toolCall"&&c.name==="task"&&typeof c.id==="string")recordTask(c.id,owner);
        if(m?.role==="toolResult"&&m.toolName==="task"&&typeof m.toolCallId==="string")recordTask(m.toolCallId,owner);
        if(e.type!=="model_usage"&&m?.role!=="assistant")continue;
        target.calls++;
        const {quality,usage}=normalizeUsage(e.type==="model_usage"?e.usage:m.usage);
        if(quality==="reported")target.reportedCalls++;else if(quality==="partial")target.partialCalls++;else target.unknownCalls++;
        if(!usage||quality==="missing"||quality==="zero-or-unreported")continue;
        for(const k of fields)if(usage[k]!==null){target.known[k]+=usage[k]!;target.fields[k]++;}
      }
    }
    const rootRows=afterInherited(rootHeader,rootEntries);
    if(!rootRows)return unavailable("Inherited root boundary unavailable");
    accumulate(rootRows,own,rootHeader.id);
    type Candidate={file:string,header:any,init:any,rows:any[]};
    let pending:Candidate[]=[];
    const visited=new Set<string>();
    const directories:string[]=[rootDir];
    while(directories.length||pending.length){
      if(signal?.aborted)return unavailable("Cancelled");
      while(directories.length){
        const dir=directories.shift()!;
        if(visited.has(dir))continue;visited.add(dir);
        try{
          const ds=lstatSync(dir);if(!ds.isDirectory()||ds.isSymbolicLink()){stats.skippedFiles++;continue;}
          // Do not traverse arbitrary artifact directories, only a linked journal's stem.
          const entries=readdirSync(dir,{withFileTypes:true});
          for(const item of entries){
            if(!item.name.endsWith(".jsonl"))continue;
            if(stats.filesExamined>=TREE_FILE_LIMIT||stats.bytesRead>=TREE_TOTAL_BYTES){stats.limitsReached=true;break;}
            stats.filesExamined++;
            if(!item.isFile()||item.isSymbolicLink()){stats.skippedFiles++;continue;}
            const file=join(dir,item.name);
            try{
              const st=lstatSync(file);
              if(!st.isFile()||st.isSymbolicLink()||st.size>TREE_FILE_BYTES||stats.bytesRead+st.size>TREE_TOTAL_BYTES){stats.skippedFiles++;if(st.size>TREE_FILE_BYTES||stats.bytesRead+st.size>TREE_TOTAL_BYTES)stats.limitsReached=true;continue;}
              // Read at most the observed size; no follow-up reads of a growing file.
              const fd=openSync(file,"r");let bytes=0;const buf=Buffer.alloc(st.size);
              try{const actual=fstatSync(fd);if(!actual.isFile()||actual.size!==st.size||actual.ino!==st.ino||actual.dev!==st.dev){stats.skippedFiles++;continue;}
                while(bytes<buf.length){const n=readSync(fd,buf,bytes,buf.length-bytes,null);if(!n)break;bytes+=n;}
              }finally{closeSync(fd);}
              stats.bytesRead+=bytes;
              if(bytes!==st.size){stats.skippedFiles++;continue;}
              const lines=buf.toString("utf8",0,bytes).split(/\r?\n/).filter(l=>l.trim());
              const rows:any[]=[];let bad=false;
              for(const line of lines){try{const parsed=JSON.parse(line);if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("non-object record");rows.push(parsed);}catch{bad=true;break;}}
              if(bad){stats.skippedFiles++;continue;}
              // OMP v19.4.9 stores an optional physical title slot BEFORE the
              // logical session header. Validate its shape like the native loader.
              if(rows[0]?.type==="title"){
                const t=rows.shift();
                if(t.v!==1||typeof t.title!=="string"||typeof t.updatedAt!=="string"||typeof t.pad!=="string"||(t.source!==undefined&&t.source!=="auto"&&t.source!=="user")){stats.rejectedTitleSlot++;stats.unlinkedJournals++;continue;}
                stats.titleSlots++;
              }
              const header=rows.shift();
              if(header?.type!=="session"||typeof header.id!=="string"||!header.id){stats.rejectedHeader++;stats.unlinkedJournals++;continue;}
              // Fresh native task sessions explicitly carry forkTrigger="task".
              // They are not conversation-copy forks. Continue excluding all
              // other fork/continuation kinds; legacy unmarked files still
              // require an exact recorded parent task call ID.
              if(header.continuationOf!==undefined||(header.forkTrigger!==undefined&&header.forkTrigger!=="task")){stats.rejectedFork++;stats.unlinkedJournals++;continue;}
              if(header.forkTrigger==="task")stats.taskForkHeaders++;
              const inits=rows.filter(e=>e?.type==="session_init"&&typeof e.parentToolCallId==="string"&&e.parentToolCallId.length>0);
              const linkIds=new Set(inits.map(e=>e.parentToolCallId));
              if(linkIds.size>1){stats.conflictingParentLink++;stats.unlinkedJournals++;continue;}
              const init=inits.find(e=>typeof e.agent==="string"&&e.agent.length>0);
              if(!init){stats.missingParentLink++;stats.unlinkedJournals++;continue;}
              const eligibleRows=afterInherited(header,rows);
              if(!eligibleRows){stats.skippedFiles++;continue;}
              // Only a numeric usage projection and task IDs are eventually returned.
              pending.push({file,header,init,rows:eligibleRows});
            }catch{stats.skippedFiles++;}
          }
        }catch(e:any){if(e?.code!=="ENOENT")stats.skippedFiles++;}
      }
      let linked=false;const remaining:Candidate[]=[];
      for(const child of pending){
        if(!taskIds.has(child.init.parentToolCallId)){remaining.push(child);continue;}
        if(sessions.has(child.header.id)){stats.duplicateSessions++;continue;}
        sessions.add(child.header.id);linkedTaskIds.add(child.init.parentToolCallId);stats.linkedSessions++;linked=true;
        const childUsage=sum();
        const parentOwners=taskOwners.get(child.init.parentToolCallId);
        const parentSessionId=parentOwners?.size===1?[...parentOwners][0]:null;
        accumulate(child.rows,childUsage,child.header.id);
        for(const k of fields){children.known[k]+=childUsage.known[k];children.fields[k]+=childUsage.fields[k];}
        for(const k of ["calls","reportedCalls","partialCalls","unknownCalls"] as const)children[k]+=childUsage[k];
        childRecords.push({sessionId:child.header.id,parentTaskCallId:child.init.parentToolCallId,parentSessionId,usage:childUsage});
        directories.push(child.file.slice(0,-6));
      }
      pending=remaining;
      if(!linked){stats.unlinkedJournals+=pending.length;stats.unmatchedParentLink+=pending.length;break;}
    }
    function project(a:Sum){return {calls:a.calls,reportedCalls:a.reportedCalls,partialCalls:a.partialCalls,unknownCalls:a.unknownCalls,
      reportedCostUSD:a.fields.reportedCostUSD?a.known.reportedCostUSD:null,
      recordedTokens:{input:a.fields.input?a.known.input:null,output:a.fields.output?a.known.output:null,cacheRead:a.fields.cacheRead?a.known.cacheRead:null,cacheWrite:a.fields.cacheWrite?a.known.cacheWrite:null},fieldCoverage:a.fields};}
    const combined=sum();for(const k of fields){combined.known[k]=own.known[k]+children.known[k];combined.fields[k]=own.fields[k]+children.fields[k];}
    for(const k of ["calls","reportedCalls","partialCalls","unknownCalls"] as const)combined[k]=own[k]+children[k];
    return {status:stats.linkedSessions?"recorded-partial":taskIds.size?"no-linked-child-journals":"no-recorded-task-calls",coverage:"incomplete-or-unknown",scope:"Own assistant/model_usage call records in root indexed entries plus linked task child journals. All task tool-result aggregates excluded, including synchronous ones.",
      ownAndAuxiliary:project(own),linkedTaskChildren:project(children),combined:project(combined),
      children:childRecords.slice(childOffset,childOffset+16).map(c=>({sessionId:c.sessionId,parentTaskCallId:c.parentTaskCallId,parentSessionId:taskOwners.get(c.parentTaskCallId)?.size===1?c.parentSessionId:null,usage:project(c.usage)})),
      childOffset,childTotal:childRecords.length,nextChildOffset:childOffset+16<childRecords.length?childOffset+16:null,
      diagnostics:{...stats,taskCallIds:taskIds.size,linkedTaskCallIds:linkedTaskIds.size,unmatchedTaskCallIds:taskIds.size-linkedTaskIds.size,ambiguousParentTaskIds:[...taskOwners.values()].filter(x=>x.size>1).length},
      note:"Independent alternative to native resources and branch usage; NEVER add them. Missing/zero-filled usage, unlinked or unpersisted children, eval, advisor journals, forks, evicted files and in-flight calls may be absent. Not actual billing. Files read only on explicit meter or resources tree."};
  }catch{return unavailable("Journal accounting failed");}
}

// V32: inexpensive, cumulative native session snapshot; no journal traversal.
// A zero native ledger is not proof of free inference. No wire/cache guarantees.

type ReclaimableSummary = { eligibleCount: number; reclaimableChars: number; top: { id: string; tool: string; chars: number }[] };

function reclaimableSummary(s:State,edits?:Map<string,string>):ReclaimableSummary {
  const rec:ReclaimableSummary={eligibleCount:0,reclaimableChars:0,top:[]};
  if(s.editsPaused)return rec;
  for(const m of eligible(s)) {
    if(edits?edits.has(m.toolCallId):s.editedIds?.has(m.toolCallId))continue;
    const visible=textOf(m).length;
    if(visible<=120)continue;
    rec.eligibleCount++;
    rec.reclaimableChars+=visible;
    rec.top.push({id:m.toolCallId,tool:m.toolName,chars:visible});
  }
  rec.top=rec.top.sort((a,b)=>b.chars-a.chars).slice(0,4);
  return rec;
}

function shouldAlertPulse(s:State,pressure:number|null,rec:ReclaimableSummary,coldCache=false):{triggered:boolean;reason:"pressure"|"cold-cache"|"bloat"|null} {
  const threshold=s.uiPrefs?.pressureThreshold??60;
  if(rec.eligibleCount===0||rec.reclaimableChars<2000)return {triggered:false,reason:null};
  if(threshold>0&&pressure!==null&&pressure>=threshold)return {triggered:true,reason:"pressure"};
  if(coldCache&&rec.reclaimableChars>=8000)return {triggered:true,reason:"cold-cache"};
  if(rec.reclaimableChars>=32000)return {triggered:true,reason:"bloat"};
  return {triggered:false,reason:null};
}
async function footer(ctx:any,s:State,opts?:{coldCache?:boolean;edits?:Map<string,string>}) {
  let context:any;
  try { context=await ctx.getContextUsage(); } catch { /* unavailable */ }
  const tokens=finite(context?.tokens), window=finite(context?.contextWindow);
  const ledger=resourceLedger(ctx);
  const recorded="recordedUSD" in ledger?ledger.recordedUSD?.total:null;
  const cache="recordedCachedInputShare" in ledger?ledger.recordedCachedInputShare:null;
  const cost=typeof recorded==="number"&&recorded>0?`$${recorded.toFixed(4)}`:"?";
  const share=typeof cache==="number"&&Number.isFinite(cache)?`${(100*cache).toFixed(1)}%`:"?";
  const elapsed=Math.max(0,Math.floor((Date.now()-s.started)/1000));
  const base=`[FH pulse] ctx~${tokens??"?"}/${window??"?"} | recorded session cost~${cost} | cache~${share} | load elapsed=${elapsed}s | observed turns=${s.observedTurns}.`;
  const reportedPct=finite(context?.percent);
  const pressure=reportedPct!==null?reportedPct:tokens!==null&&window!==null&&window>0?(tokens/window)*100:null;
  const rec=reclaimableSummary(s,opts?.edits);
  const alert=shouldAlertPulse(s,pressure,rec,opts?.coldCache);
  if(!alert.triggered)return `${base} Estimates/partial ledger; no action needed.`;
  const topList=rec.top.map(r=>`${r.id}(${r.tool}:${r.chars})`).join(", ");
  return `${base} Reclaimable≈${rec.reclaimableChars} chars across ${rec.eligibleCount} result(s)${alert.reason==="cold-cache"?" (cold cache after model switch)":alert.reason==="pressure"&&pressure!==null?` (pressure ${pressure.toFixed(1)}%)`:""}. Review: freehand_context(action="inspect"). If results are stale, use action="drop" with exact ids[]; shorten useful evidence instead. Keep what you still need. Candidates: [${topList}].`;
}

// One neutral, model-facing resource line. Values only: no advice or candidates.
function compactCount(value:number|null):string {
  if(value===null||!Number.isFinite(value))return "?";
  const abs=Math.abs(value);
  if(abs<999.5)return String(Math.round(value));
  if(abs<999_500)return `${fixed(value/1_000,1)}k`;
  return `${fixed(value/1_000_000,1)}M`;
}
function fixed(value:number,digits:number):string {
  return value.toFixed(digits).replace(/\.0+$/,"").replace(/(\.\d*?)0+$/,"$1").replace(/\.$/,"");
}
function elapsedText(started:unknown):string {
  if(typeof started!=="number"||!Number.isFinite(started))return "?";
  const seconds=Math.max(0,Math.floor((Date.now()-started)/1_000));
  if(seconds<60)return `${seconds}s`;
  if(seconds<3_600)return `${Math.floor(seconds/60)}m${seconds%60}s`;
  return `${Math.floor(seconds/3_600)}h${Math.floor((seconds%3_600)/60)}m`;
}
type MeterContext = { sessionManager?: { getHeader?: () => { timestamp?: unknown } | null } };
// Prefer the native session header timestamp (persists across resume) over the
// plugin's in-memory load time; fall back to it only when the host omits one.
function sessionStarted(ctx: MeterContext | null | undefined, s: State): unknown {
  try {
    const raw = ctx?.sessionManager?.getHeader?.()?.timestamp;
    const parsed = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  } catch { /* fall back to the in-memory start */ }
  return s?.started;
}
function commaCount(value:number):string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g,",");
}
// The latest provider request's input size: the newest assistant usage in the
// active branch. Missing, zero-filled, or partial usage is unknown, not zero.
function latestAssistantInput(ctx:any):number|null {
  try {
    const branch=ctx?.sessionManager?.getBranch?.();
    if(!Array.isArray(branch))return null;
    for(let i=branch.length-1;i>=0;i--){
      const entry=branch[i];
      if(entry?.type!=="message"||entry?.message?.role!=="assistant")continue;
      const {quality,usage}=normalizeUsage(entry.message.usage);
      if(!usage||quality==="missing"||quality==="zero-or-unreported")return null;
      if(usage.input===null||usage.cacheRead===null||usage.cacheWrite===null)return null;
      return usage.input+usage.cacheRead+usage.cacheWrite;
    }
  } catch { /* unavailable */ }
  return null;
}
// FreeHand's status_line, with the meter's existing known/unknown handling.
function freehandMeterLine(ctx:any,s:State,context:any,opts:{turn?:number;transcriptStatus?:string|null}|undefined,status:string):string {
  const tokens=latestAssistantInput(ctx)??finite(context?.tokens),window=finite(context?.contextWindow);
  const ledger=resourceLedger(ctx);
  const recorded="recordedTokens" in ledger?ledger.recordedTokens:null;
  let input=finite(recorded?.input),cacheRead=finite(recorded?.cacheRead),cacheWrite=finite(recorded?.cacheWrite),out=finite(recorded?.output);
  let cost="recordedUSD" in ledger?finite(ledger.recordedUSD?.total):null;
  // Some providers report usage only on a run's final message, so mid-run totals
  // read as all zeros. Zero recorded tokens after a completed request is unknown, not zero.
  if((input??0)+(cacheRead??0)+(cacheWrite??0)+(out??0)===0){input=cacheRead=cacheWrite=out=null;if(!cost)cost=null;}
  const totalIn=input!==null&&cacheRead!==null&&cacheWrite!==null?input+cacheRead+cacheWrite:null;
  const observed=finite(s?.observedTurns);
  const turn=finite(opts?.turn)??observed;
  const started=sessionStarted(ctx,s);
  const elapsed=typeof started==="number"&&Number.isFinite(started)?Math.max(0,Date.now()-started)/60_000:null;
  const line=`[harness] turn ${turn===null?"?":Math.floor(turn)} | context ${tokens===null?"?":commaCount(tokens)}${window===null?"":` / ${commaCount(window)}`} tokens | total in ${totalIn===null?"?":commaCount(totalIn)} (cached ${cacheRead===null?"?":commaCount(cacheRead)}) out ${out===null?"?":commaCount(out)}${cost===null?"":` | $${cost.toFixed(2)}`} | ${elapsed===null?"?":elapsed.toFixed(1)} min elapsed`;
  return status?`${line} | ${status}`:line;
}
async function meterLine(ctx:any,s:State,opts?:{turn?:number;transcriptStatus?:string|null}):Promise<string> {
  let context:any;
  try { context=await ctx?.getContextUsage?.(); } catch { /* unavailable */ }
  const status=typeof opts?.transcriptStatus==="string"?opts.transcriptStatus.replace(/\s+/g," ").trim():"";
  if(s?.meterStyle==="freehand")return freehandMeterLine(ctx,s,context,opts,status);
  const tokens=finite(context?.tokens), window=finite(context?.contextWindow);
  const reported=finite(context?.percent);
  const pressure=reported!==null?reported:tokens!==null&&window!==null&&window>0?(tokens/window)*100:null;
  const ledger=resourceLedger(ctx);
  const recorded="recordedUSD" in ledger?finite(ledger.recordedUSD?.total):null;
  const total="recordedTokens" in ledger?finite(ledger.recordedTokens?.total):null;
  const cache="recordedCachedInputShare" in ledger?finite(ledger.recordedCachedInputShare):null;
  const cost=recorded===null?"?":`$${recorded.toFixed(2)}`;
  const cached=cache===null?"?":`${fixed(cache*100,1)}%`;
  const observed=finite(s?.observedTurns);
  const turn=finite(opts?.turn)??observed;
  const line=`[meter] turn ${turn===null?"?":Math.floor(turn)} | ctx ${compactCount(tokens)}/${compactCount(window)} (${pressure===null?"?":`${fixed(pressure,1)}%`}) | tok ${compactCount(total)} cached ${cached} | ${cost} | ${elapsedText(sessionStarted(ctx,s))}`;
  return status?`${line} | ${status}`:line;
}


// ---- capabilities.ts ----


// V31: one compact entry point; exact action names and authorization unchanged.
const HELP_TOPICS:Record<string,Record<string,string>> = {
  context:{inspect:"List active result IDs (offset pages 25).",groups:"Group active editable results by user turn or tool-call batch; query=turn|batch, optional id selects exact group; offset pages.",history:"Search recorded user/assistant/tool text on current branch (literal query, offset). For other sessions use native history:// where permitted.",archive:"Find inactive recorded text results (optional literal query, offset).",cache:"Inspect cache position of id or ids; historical cache share, not a prediction.",output:"Find native spill references for exact result id; use native read for raw data.",recall:"Read recorded original for exact id; query searches literal matching lines, offset pages.",shorten:"Replace exact active text result with shorter summary; id and summary required.",drop:"Hide old exact active text result by single id or batch ids (1–25 exact eligible tool-result IDs); original retained.",restore:"Clear saved overlay for id or 1–25 exact ids.",reset:"Clear all saved overlays on current branch."},
  resources:{pulse:"Compact host context, recorded session cost/cache, elapsed time and reclaimable hotspot hints when pressure, stale-bloat or cold-cache model-switch thresholds trip; unknown is not zero.",meter:"Detailed usage, native ledger and separate linked journal tree; offset pages child records. Never add these views.",breakdown:"Native host context categories.",effort:"Inspect effort grant; optional level changes only within user-authorized model ceiling.",models:"Authenticated model catalog; query, offset, or query=@role."},
  capabilities:{skills:"Search verified skill catalog (query, offset); read skill natively before use.",tools:"Inspect user-granted tools; id or ids activates only exact authorized native names.",prompt:"Show prompt preparation report.",help:"List topics or query a topic/action for details."},
  batch:{transcript_export:"Export 1–25 exact eligible result IDs via id or ids, max 1 MiB; edit only results[].text (null=drop); keep file private.",transcript_apply:"Validate and atomically commit prepared transcript edits; originals preserved.",transcript_discard:"Discard temporary export without applying."},
  experimental:{assistant_inspect:"Only when user explicitly enabled experimental assistant overlays: list eligible unsigned historical text. Exact ID for shorten/recall/restore; no drop/export. Native replay may reject edits. Prefer native Shake when available."}
};
function operationHelp(queryRaw:unknown) {
  const q=typeof queryRaw==="string"?queryRaw.trim().toLowerCase():"";
  const topics=Object.fromEntries(Object.entries(HELP_TOPICS).map(([k,v])=>[k,Object.keys(v)]));
  if(!q)return {topics,note:"Optional operations; query a topic or action for details. Positive triggers: reclaimable hotspots, cold-cache model switch, or recall of recorded originals. No routine maintenance required; editing may disturb cache. Native history and permissions remain unchanged."};
  if(Object.prototype.hasOwnProperty.call(HELP_TOPICS,q))return {topic:q,actions:HELP_TOPICS[q]};
  for(const [topic,actions] of Object.entries(HELP_TOPICS))if(Object.prototype.hasOwnProperty.call(actions,q))return {topic,action:q,usage:actions[q]};
  return {status:"unknown-topic",topics};
}


// Discover the existing native usage command rather than spawning a second
// quota poller. No command, network access or credential lookup occurs here.
const quotaDiscovery = {
  command: "omp usage --json --redact",
  providerExample: "omp usage --json --redact --provider anthropic",
  note: "Optional when quota affects a task. Use native usage reports only if permitted; inspect relevant provider windows and reset times, not account identifiers. Missing quota is unknown, not unlimited. Avoid repeated polling, raw credential access and reset/redeem operations. Native routing, user budgets and permissions still apply."
};
// Read-only host catalog. Never serialize a raw model, registry, account or credential.
function modelDiscovery(ctx:any, queryRaw:unknown, offsetRaw:unknown) {
  const api=ctx.models;
  if(!api || typeof api.list!=="function" || typeof api.current!=="function") return {status:"unavailable",reason:"Host model query facade unavailable"};
  const query=typeof queryRaw==="string"?queryRaw.trim().slice(0,200):"";
  const offset=typeof offsetRaw==="number"&&Number.isFinite(offsetRaw)?Math.max(0,Math.floor(offsetRaw)):0;
  const boundedString=(v:unknown)=>typeof v==="string"?v.slice(0,300):null;
  const key=(m:any)=>typeof m?.provider==="string"&&typeof m?.id==="string"?`${m.provider}/${m.id}`:null;
  const current=api.current();
  const currentKey=key(current);
  const family=(m:any)=>{try{return m && typeof api.family==="function"?api.family(m):null;}catch{return null;}};
  const currentFamily=family(current);
  const summarize=(m:any)=>{
    if(!key(m)) return null;
    const f=family(m);
    return {model:boundedString(key(m)),name:boundedString(m.name),kind:boundedString(m.kind??"chat"),
      sameFamilyAsCurrent:typeof f==="string"&&typeof currentFamily==="string"?f===currentFamily:null,
      contextWindow:finite(m.contextWindow),maxOutputTokens:finite(m.maxTokens),
      efforts:effortChoices({model:m}),
      inputModalities:Array.isArray(m.input)?[...new Set(m.input.filter((v:unknown)=>v==="text"||v==="image"||v==="audio"||v==="video"))]:null,
      catalogPriceUSDPerMillion:{input:finite(m.cost?.input),output:finite(m.cost?.output),cacheRead:finite(m.cost?.cacheRead),cacheWrite:finite(m.cost?.cacheWrite)}};
  };
  const models=api.list();
  if(!Array.isArray(models)) return {status:"unavailable",reason:"Host catalog not available"};
  const all=new Map<string,any>();
  for(const m of models){const k=key(m);if(k && (m.kind===undefined||m.kind==="chat")&&!all.has(k))all.set(k,m);}
  // Only explicit role aliases are resolved; no speculative automatic model selection.
  let resolved=null;
  if(query.startsWith("@") && typeof api.resolve==="function") {
    const candidate=api.resolve(query);
    const k=key(candidate);
    if(k && all.has(k)) resolved=summarize(all.get(k));
    return {status:resolved?"resolved":"not-found",query,current:summarize(current),resolved,quotaDiscovery,
      note:"Base model only; native task role, allowlist, effort and routing rules still apply. Catalog prices are not billing or quota data."};
  }
  const words=query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches=[...all.values()].filter(m=>words.every(w=>`${key(m)} ${typeof m.name==="string"?m.name:""}`.toLowerCase().includes(w)))
    .sort((a,b)=>Number(key(b)===currentKey)-Number(key(a)===currentKey)||key(a)!.localeCompare(key(b)!));
  const size=8;
  return {status:"available",query,current:summarize(current),total:matches.length,offset,nextOffset:offset+size<matches.length?offset+size:null,
    results:matches.slice(offset,offset+size).map(summarize),quotaDiscovery,
    note:"Read-only authenticated chat-model catalog, not a capability ranking or quota check. Native task allowlists, role restrictions, provider availability and user budgets still apply. Catalog prices may differ from actual billing."};
}


// ---- prompt.ts ----


// Transform only registry-verified skill description rows. Preserve all other
// lines, including native skill-use instructions and project/always-apply rules.
// Accept the dedicated XML listing seen at runtime and the native Markdown template.
function prepareCatalog(base:string[], hostSkills:unknown) {
  type Hit = {index:number; row:SkillRow; prefix:string};
  const diagnostics={registrySize:0, xmlOpen:0, xmlClose:0, markdownAnchors:0, matchedRows:0, format:"unknown"};
  const unchanged = (status:string, rows:SkillRow[] = []) => ({blocks:base,rows,status,diagnostics});
  if (!Array.isArray(hostSkills)) return unchanged("host-skill-registry-unavailable");
  const norm=(v:string)=>v.trim().replace(/\s+/g," ");
  const known=new Map<string,string>();
  for(const value of hostSkills) {
    if (!value || typeof value.name!=="string" || typeof value.description!=="string") continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(value.name)) continue;
    if (known.has(value.name) && known.get(value.name)!==norm(value.description)) return unchanged("ambiguous-registry-entry");
    known.set(value.name,norm(value.description));
  }
  diagnostics.registrySize=known.size;
  if(!known.size) return unchanged("empty-skill-registry");
  const parts=base.map(block=>block.split(/(\r?\n)/));
  const positions=(pattern:RegExp)=>parts.flatMap((lines,i)=>lines.flatMap((line,j)=>j%2===0&&pattern.test(line.trim())?[{i,j}]:[]));
  const opens=positions(/^<skills>$/), closes=positions(/^<\/skills>$/);
  const anchors=positions(/^Matching skill\s*→\s*MUST read skill:\/\/ first\.$/);
  diagnostics.xmlOpen=opens.length; diagnostics.xmlClose=closes.length; diagnostics.markdownAnchors=anchors.length;
  let i:number,start:number,end:number,xml=false;
  if(opens.length||closes.length) {
    if(opens.length!==1 || closes.length!==1 || opens[0].i!==closes[0].i || opens[0].j>=closes[0].j) return unchanged("ambiguous-xml-skill-block");
    i=opens[0].i; start=opens[0].j+2; end=closes[0].j; xml=true; diagnostics.format="xml";
    // Refuse a skills block embedded in project instructions or another explicit
    // project-rule block rather than altering a quoted example in such content.
    const prefix=parts[i].slice(0,opens[0].j).join("");
    for(const tag of ["repo-rules","project-rules","user-instructions","system-reminder"]) {
      if(prefix.lastIndexOf(`<${tag}>`)>prefix.lastIndexOf(`</${tag}>`)) return unchanged("skills-block-inside-protected-section");
    }
  } else {
    if(anchors.length!==1) return unchanged("native-skill-anchor-not-unique");
    i=anchors[0].i; start=anchors[0].j+2; end=parts[i].length; diagnostics.format="markdown";
    if(!parts[i].slice(0,start).some(line=>line.trim()==="# Skills & Rules")) return unchanged("native-section-not-found");
  }
  const lines=parts[i], hits:Hit[]=[], seen=new Set<string>();
  for(let j=start;j<end;j+=2) {
    const line=lines[j];
    if(!line.trim()) continue;
    const m=/^(\s*(?:[-*]\s+)?)([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
    if(!m || !known.has(m[2]) || known.get(m[2])!==norm(m[3])) {
      // Markdown rows must form the first contiguous run after the anchor.
      // In XML leave unrelated lines intact; never remove a non-matching line.
      if(!xml) break;
      continue;
    }
    if(seen.has(m[2])) return unchanged("duplicate-skill-row");
    seen.add(m[2]); hits.push({index:j,row:{name:m[2],description:m[3]},prefix:m[1]});
  }
  diagnostics.matchedRows=hits.length;
  if(!hits.length) return unchanged("no-verifiable-skill-rows");
  const rows=hits.map(h=>h.row);
  // Replace only verified single lines, not the entire enclosing block. Unknown
  // descriptions, headings and native instructions are retained byte-for-byte.
  const out=lines.slice();
  for(const hit of hits) out[hit.index]=`${hit.prefix}${hit.row.name}`;
  const first=hits[0].index;
  const newline=lines[first+1]||"\n";
  out[first]=`Skill catalog: search the verified descriptions with ${TOOL} action=skills and query=<keywords>. Read applicable skill:// entries before proceeding; native skill rules still apply.${newline}${out[first]}`;
  const prepared=out.join("");
  if(prepared.length>=base[i].length) return unchanged("catalog-not-smaller",rows);
  const blocks=base.slice(); blocks[i]=prepared;
  return {blocks,rows,status:"prepared",diagnostics};
}


// A native template is an explicit launch-time choice, not an extension profile.
// Only recognize our exact rendered header at the start of block zero.
function prepareSelectedTactics(base:string[], mode:PromptMode):{blocks:string[];report:TacticsReport} {
  const nativeHeader="You are a coding agent working in OMP.\nFreehand native-minimal template v30.";
  const prefix=base[0]?.replace(/\r\n/g,"\n")??"";
  if(prefix===nativeHeader||prefix.startsWith(nativeHeader+"\n")) {
    return {blocks:base,report:{mode:"native-minimal",status:"native-template-rendered",sections:[],savedChars:0}};
  }
  return mode==="freehand"||mode==="raw" ? prepareFreehand(base,mode) : prepareTactics(base,mode);
}

// Optional, deliberately selective prompt simplification. Only the exact native
// General section of OMP 19.4.x is replaced; never replace whole system blocks.
// Keep tool I/O, permissions, verification, delegation gates, and project rules.
function prepareTactics(base:string[], mode:PromptMode):{blocks:string[];report:TacticsReport} {
  const unchanged=(status:string)=>({blocks:base,report:{mode,status,sections:[],savedChars:0}});
  if(mode==="normal") return unchanged("native");
  const parts=base.map(b=>b.split(/(\r?\n)/));
  const positions=(line:string)=>parts.flatMap((p,i)=>p.flatMap((v,j)=>j%2===0&&v.trim()===line?[{i,j}]:[]));
  const policy=positions("⁂ Tool Policy"), general=positions("# General"), io=positions("# Tool I/O");
  if(policy.length!==1||general.length!==1||io.length!==1) return unchanged("native-tactics-anchor-not-unique");
  const a=policy[0], g=general[0], b=io[0];
  if(a.i!==g.i||g.i!==b.i||!(a.j<g.j&&g.j<b.j)) return unchanged("native-tactics-boundary-mismatch");
  const lines=parts[a.i];
  // Do not treat a template example in a project or skill as native guidance.
  const prior=base.slice(0,a.i).join("\n")+"\n"+lines.slice(0,a.j).join("");
  if(!/^You are omp's trusted coding assistant\./m.test(prior)||!/^⁂ Runtime\s*$/m.test(prior)) return unchanged("native-prompt-signature-missing");
  for(const tag of ["project-context","repo-rules","project-rules","generic-rules","domain-rules","skills","user-instructions","system-reminder"]){
    if(prior.lastIndexOf(`<${tag}>`)>prior.lastIndexOf(`</${tag}>`)) return unchanged("protected-section");
  }
  if(/<project-context(?:\s|>)/.test(prior)) return unchanged("after-project-footer");
  if(lines.slice(a.j+2,g.j).some((v,j)=>j%2===0&&v.trim())) return unchanged("unexpected-policy-header-content");
  const body=lines.slice(g.j+2,b.j).filter((v,j)=>j%2===0).map(v=>v.trim()).filter(Boolean);
  const known=[
    "Every turn costs seconds: batch independent reads, searches, and edits into the fewest turns. SHOULD resolve prerequisites, parallelize independent calls. Retry empty/partial/narrow results differently.",
    "- **Direct entry.** Request names a file? Read it on turn 1. Names a symbol or command? Search for it, or run only that command. NEVER spend a turn on exploratory `ls`, `find`, `cat`, or `git log`.",
    "- **Single-pass edits.** Batch every known edit, including existing tests asserting a value or symbol you changed, into one call. NEVER confirm an edit by re-reading or grepping."
  ];
  if(body.length!==known.length||body.some((v,i)=>v!==known[i])) return unchanged("native-tactics-text-mismatch");
  const newline=lines[g.j+1]||"\n";
  const text="Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.";
  const original=lines.slice(g.j+2,b.j).join("");
  const replacement=text+newline+newline;
  if(replacement.length>=original.length) return unchanged("not-smaller");
  const blocks=base.slice();
  blocks[a.i]=lines.slice(0,g.j+2).join("")+replacement+lines.slice(b.j).join("");
  return {blocks,report:{mode,status:"prepared",sections:["Tool Policy / General"],savedChars:original.length-replacement.length}};
}


// Stronger, opt-in strategy reduction. Not a raw system-prompt replacement:
// native runtime metadata, custom instructions, approval and project blocks stay.
// Only recognized stock tactics in a uniquely anchored native policy block are
// replaced. Unknown lines are kept. Never rewrite rules embedded in XML/footer.
function prepareFreehandCore(base:string[], mode:"freehand"|"raw"="freehand"):{blocks:string[];report:TacticsReport} {
  const unchanged=(status:string)=>({blocks:base,report:{mode,status,sections:[],savedChars:0}});
  const minimal=prepareTactics(base,"minimal");
  if(minimal.report.status!=="prepared") return unchanged(minimal.report.status);
  const fallback=(status:string)=>({blocks:minimal.blocks,report:{mode,status,sections:minimal.report.sections,savedChars:minimal.report.savedChars}});
  const blocks=minimal.blocks.slice();
  const loc=(pattern:RegExp)=>blocks.flatMap((b,i)=>b.split(/\r?\n/).flatMap((line,j)=>pattern.test(line.trim())?[{i,j}]:[]));
  const policy=loc(/^⁂ Tool Policy$/), role=loc(/^You are omp's trusted coding assistant\.$/), runtime=loc(/^⁂ Runtime$/);
  const workflow=loc(/^⁂ Workflow$/), delivery=loc(/^⁂ Delivery$/), critical=loc(/^⁂ Critical$/);
  if([policy,role,runtime,workflow,delivery,critical].some(a=>a.length!==1)) return fallback("partial-minimal-boundaries-not-unique");
  const i=policy[0].i;
  if(![role,runtime,workflow,delivery,critical].every(a=>a[0].i===i)||!(role[0].j<runtime[0].j&&runtime[0].j<policy[0].j&&policy[0].j<workflow[0].j&&workflow[0].j<delivery[0].j&&delivery[0].j<critical[0].j)) return fallback("partial-minimal-boundary-mismatch");
  const lines=blocks[i].split(/(\r?\n)/);
  const normal=(v:string)=>v.trim().replace(/^[-*]\s+/,"").replace(/\*\*/g,"");
  // Exact or tightly bounded stock-line signatures. Keep unknown lines, including
  // extension-added policy; do not strip a whole section by heading alone.
  const rules:Record<string,{match:RegExp;replacement?:string}[]>={
    "Specialized Tools":[
      {match:/^Language server available: MUST use `[^`]+` for definitions, type definitions, implementations, references, hover; code actions for refactors\/imports\/fixes\. NEVER text-search\/edit for code intelligence\.$/,replacement:"Use language-server intelligence or other suitable tools when useful."},
      {match:/^Unknown behavior\/location: descriptive `[^`]+` FIRST; NEVER guess `grep`\/`glob` targets\.$/},
      {match:/^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/}
    ],
    "Exploration":[
      {match:/^NEVER open guessed files\.(?: Read `[^`]+` hits only\.)?(?: Read small files whole; ranges only for large files\. NEVER re-read content you already have\.)?$/,replacement:"Choose an evidence-driven exploration strategy."},
      // The stock path-resolution/scan-scope restriction is intentionally retained.
    ],
    "Delegation":[
      // Explicit user-request gates and other authorization text are never matched.
      {match:/^Delegation (?:is )?default\.$/},
      {match:/^Delegation preferred\.$/},
      {match:/^(?:Delegation (?:is )?default\. )?Once design settles, MUST fan work to `[^`]+`, except ONLY: approximately-under-30-line single-file edit; direct answer\/explanation without code changes; or user explicitly asks you to run a command\. All other multi-file changes, refactors, features, tests, investigations MUST decompose\/delegate\.$/,replacement:"Delegate when it improves the task, within existing delegation permissions."},
      {match:/^(?:Delegation preferred\. )?Once design settles, SHOULD fan substantial work to `[^`]+`; multi-file changes, refactors, features, tests, investigations strong candidates\.(?: Judge small single-file\/interactive work\.)?$/,replacement:"Delegate when useful and authorized."},
      {match:/^Judge small single-file\/interactive work\.$/},
      {match:/^NEVER delegate one slice\. One subagent for one job, a slice you already have open, cleanup \(comment trims, changelog lines, formatting, sub-30-line edits\), or a direct question: do it yourself\.$/},
      {match:/^NEVER babysit\. Spawn → keep working → read the auto-delivered result(?:; use `wait` only when completely blocked)?\.$/},
      {match:/^Map unknown code via `[^`]+`, not reading file after file yourself\. NEVER abandon phases under scope pressure: delegate, don't shrink\.$/,replacement:"Choose the exploration and delegation strategy appropriate to the task."}
    ],
    "Delegation gates":[
      // Preserve task scope, permissions, and context hand-off requirements.
      {match:/^Fan genuine slices (?:in one `tasks\[\]` batch|in parallel calls)\. NEVER pad, serialize independent work, or spawn then idle(?:; one read-only scout while working allowed)?\.$/,replacement:"Parallelize independent work when useful."}
    ],
    "1. Before Editing":[
      {match:/^Exported symbol changes: MUST run `[^`]+` references first\.$/,replacement:"Check affected references and callers when changing exported symbols."}
    ],
    "2. Verify":[ 
      {match:/^Work statically: investigate, plan, apply\. Run nothing while edits are still coming\. Only once you think you're done, verify, then stop:$/,replacement:"Choose an effective iteration and verification strategy. Verify the final behavior with checks appropriate to the change and project requirements."},
      {match:/^Question or investigation: read and answer; the output is the proof; execute nothing\.$/},
      {match:/^Change that keeps behavior \(rename, move, signature, import, typing\): the static check the project defines \(a `check`, `typecheck`, `lint`, or compile script in its manifest\) is the whole verification\. NEVER run tests for it\. None defined\? The one test file touching the edit\.$/},
      {match:/^Behavior change: the command or test the request names; else the test files exercising the changed behavior\. A whole suite ONLY when nothing narrower covers the change\.$/},
      {match:/^Asked to verify, optimize, or measure: the request does not widen the check\. Verify with the tests of the code in question and of its callers\. Optimize and measure on a micro-benchmark or a scaled-down input that runs in a second: quick timings between edits are the work there, so iterate on them, and run the full case once, last\. A reported slowness is the baseline; NEVER rerun the slow case to see it\.$/,replacement:"Use relevant tests and representative measurements when optimizing or verifying."},
      {match:/^New tests ONLY on request or for edge cases\.$/}
    ],
    "Critical":[
      {match:/^NEVER narrate or weigh session limits, token budgets, or effort estimates\.$/},
      {match:/^NEVER re-audit applied edits or run git to validate them\.$/},
      {match:/^NEVER run checks between edits, and NEVER yield a code change unverified: after the last edit, run the cheapest checks that cover it and each edge case the request names\.$/,replacement:"Verify code changes after the final edit, including requested edge cases. Report any checks that could not run."},
      {match:/^Every check and measurement runs in seconds, on the code in question alone: its tests and its callers', a micro-benchmark, a scaled-down input\. NEVER the whole suite, the full benchmark, or the full slow case when one of those answers the question\. A reported slowness is the baseline, not something to reproduce\.$/,replacement:"Choose checks and measurements proportional to the task."}
    ]
  };
  // Raw is an experimental stock-policy reduction, NOT a replacement of the
  // runtime inventory or project prompt. Exact stock lines only, in the same
  // verified native sections as Freehand. Never delete an unknown instruction.
  const rawRules:typeof rules={};
  if(mode==="raw"){
    const add=(section:string, text:string, replacement?:string)=>{
      const escaped=text.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      (rawRules[section]??=[]).push({match:new RegExp(`^${escaped}$`),replacement});
    };
    add("General","Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.","Choose your own strategy; respect user, project, tool and authorization constraints.");
    add("1. Before Editing","Reuse existing patterns; NEVER add a second convention.","Follow project conventions.");
    add("1. Before Editing","Tool failed or file changed underneath? Re-read first.");
    add("1. Before Editing","Update todos; skip trivial requests.");
    add("2. Verify","About to edit code without knowing the project's checks? Read its manifest's scripts alongside your first reads.");
    add("2. Verify","Unless you see green after your last change, continue the process, NEVER yield.","Verify the final change; report genuine blockers or failed checks.");
    add("2. Verify","Reported failure whose cause the code does not show? Reproduce it once before editing.");
    add("2. Verify","Fix the root cause wherever it lives; include every directly affected caller and existing assertion in the edit.","Fix causes and affected behavior.");
    add("2. Verify","New tests MUST catch plausible consumer-visible bugs; deterministic, isolated, full-suite-safe. NEVER test wiring, echoes, source text, incidental defaults, tautologies, bare not-throw, length-grew.","Use meaningful, deterministic tests.");
    add("2. Verify","Tests your change breaks: delete ones that pin mutable contracts, update where behavior is new, NEVER re-pin.","Maintain tests for the intended behavior.");
    add("3. Cleanup","After smoke proof: permanent fix/feature: delete throwaway scripts. Docs/changelog only when documented or user-visible behavior changed: user terms, repo's own conventions; NEVER implementation details, work logs, session narratives.","Clean up temporary work and update relevant documentation.");
    add("Delivery","Solve the real ask: no symptom fixes (suppressed errors, special-cased input), no defensive code for states that cannot occur (redundant validation, blanket retries, catch-alls).","Solve the underlying problem without hiding errors.");
    add("Delivery","Replacing or renaming existing code? Clean cutover: migrate every caller; remove obsolete code, comments, aliases, re-exports; no shims.","Handle affected callers and obsolete code according to project requirements.");
    add("Delivery",'Done = every requested behavior, end to end. NEVER stubs, placeholders, mocks, no-ops, fake fallbacks, `TODO`s, "follow-up"/"MVP" deferrals, narrowed tests, or silently narrowed scope; shrink only with explicit user approval.',"Complete the requested scope; do not fake completion or silently narrow it.");
    add("Delivery","Blocked only when tools can't reach the info; a failed check is not a blocker. Finish reachable work, then state what's missing and what you tried. NEVER ask for info tools can find.","Finish reachable work and explain real blockers; ask only when necessary.");
    add("Critical","NEVER yield while actionable work remains; a finished phase or todo is not a stop.","Finish the requested work or explain blockers.");
    add("Critical","Changed what a function returns or prints? Tests of its callers assert on that output without naming it. Find the callers in the sources, run their test files and its own once, and update assertions on the old output.","Verify changed contracts and affected callers.");
  }
  const sections=new Set(minimal.report.sections);
  const out=lines.slice();
  let section="";
  // Only stock, balanced native wrappers are traversed. Never resume past an
  // unknown boundary. Already verified edits before that boundary stay applied.
  let boundary="end-of-native-block", skippedNativeBlocks=0, matchedLines=0;
  let blockedSection:string|undefined, blockedTag:string|undefined, blockedLine:number|undefined;
  let rewrittenCriticalBlocks=0, reachedCritical=false, blocked=false, rawMatchedLines=0;
  const headingPattern=/^(?:#{1,6}\s+|⁂\s+)(.+)$/;
  const tagPattern=/^<\/?([A-Za-z][\w-]*)(?:\s[^>]*)?\s*\/?>/;
  const rewrite=(j:number)=>{
    const rawMatch=rawRules[section]?.find(r=>r.match.test(normal(lines[j])));
    const match=rawMatch??rules[section]?.find(r=>r.match.test(normal(lines[j])));
    if(!match)return;
    if(rawMatch)rawMatchedLines++;
    if(match.replacement){const indent=lines[j].match(/^\s*(?:[-*]\s+)?/)?.[0]??"";out[j]=indent+match.replacement;}
    else {out[j]="";if(j+1<out.length)out[j+1]="";}
    sections.add(section);matchedLines++;
  };
  const stop=(reason:string,j:number,tag?:string)=>{
    boundary=reason;blocked=true;blockedSection=section;blockedTag=tag;blockedLine=j/2+1;
  };
  for(let j=policy[0].j*2;j<lines.length;j+=2){
    const line=lines[j].trim();
    if(/^(```|~~~)/.test(line)) {stop("code-fence",j);break;}
    const tag=tagPattern.exec(line);
    if(tag){
      if(line==="<critical>"&&(section==="Specialized Tools"||section==="Critical")){
        // A wrapper may never cross a heading, a second tag, or a fence.
        let close=j+2;
        for(;close<lines.length;close+=2){
          const inner=lines[close].trim();
          if(inner==="</critical>")break;
          if(tagPattern.test(inner)||headingPattern.test(inner)||/^(```|~~~)/.test(inner))break;
        }
        if(close<lines.length&&lines[close].trim()==="</critical>"){
          const body=lines.slice(j+2,close).filter((_,k)=>k%2===0).map(v=>v.trim()).filter(Boolean);
          if(section==="Specialized Tools"){
            // Keep native tool routing and QA guidance verbatim.
            const edit=body.length===1&&/^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/.test(body[0]);
            const qa=body.length===1&&/^Automated QA:/.test(body[0])&&/\breport_issue\b/.test(body[0]);
            if(edit||qa){skippedNativeBlocks++;j=close;continue;}
          }else if(reachedCritical&&j>critical[0].j*2&&lines.slice(critical[0].j*2+2,j).every(v=>!v.trim())&&body.some(v=>[...rules.Critical,...(rawRules.Critical??[])].some(r=>r.match.test(normal(v))))){
            // Rewrite recognized tactics only; keep wrapper and unknown lines.
            for(let k=j+2;k<close;k+=2)rewrite(k);
            rewrittenCriticalBlocks++;boundary="end-native-critical";break;
          }
        }
      }
      // Project/footer content, or an unfamiliar native layout: no changes
      // from here onward, including any later lookalike headings.
      if(reachedCritical&&tag[1]==="project-context"){boundary="project-context";break;}
      stop("protected-xml",j,tag[1]);break;
    }
    const heading=headingPattern.exec(line);
    if(heading){
      if(j===critical[0].j*2) reachedCritical=true;
      else if(reachedCritical){boundary="after-critical-heading";break;}
      section=heading[1];continue;
    }
    rewrite(j);
  }
  const diagnostics={boundary,skippedNativeBlocks,matchedLines,blockedSection,blockedTag,line:blockedLine,rewrittenCriticalBlocks,...(mode==="raw"?{rawMatchedLines}:{})};
  blocks[i]=out.join("");
  const savedChars=base.join("\n").length-blocks.join("\n").length;
  if((sections.size<=1&&rawMatchedLines===0)||savedChars<=minimal.report.savedChars) return {blocks:minimal.blocks,report:{mode,status:blocked?"partial-minimal-protected-boundary":"partial-minimal-only",sections:minimal.report.sections,savedChars:minimal.report.savedChars,diagnostics}};
  return {blocks,report:{mode,status:blocked||!reachedCritical?(mode==="raw"?"partial-raw-protected-boundary":"partial-freehand-protected-boundary"):mode==="raw"&&rawMatchedLines===0?"partial-freehand-only":"prepared",sections:[...sections],savedChars,diagnostics}};
}


// The native project-prompt footer is separate from project content. Match the
// entire stock main-agent footer, immediately after the unique project wrapper.
// Never search/replace inside project rules or arbitrary extension instructions.
function prepareFreehand(base:string[], mode:"freehand"|"raw"="freehand"):{blocks:string[];report:TacticsReport} {
  const result=prepareFreehandCore(base,mode);
  const d=result.report.diagnostics;
  if(result.report.status!=="prepared"||!d)return result;
  const finish=(status:string)=>{d.projectFooter=status;return result;};
  const parts=result.blocks.map(b=>b.split(/(\r?\n)/));
  const locations=(tag:string)=>parts.flatMap((p,i)=>p.flatMap((v,j)=>j%2===0&&v.trim()===tag?[{i,j}]:[]));
  const opens=locations("<project-context>"), closes=locations("</project-context>");
  if(!opens.length&&!closes.length)return finish("absent");
  if(opens.length!==1||closes.length!==1||opens[0].i!==closes[0].i||opens[0].j>=closes[0].j)return finish("ambiguous-project-wrapper");
  const close=closes[0];
  // Main native policy must precede project context, not a project example.
  const native=locations("⁂ Critical");
  if(native.length!==1||native[0].i>opens[0].i||(native[0].i===opens[0].i&&native[0].j>=opens[0].j))return finish("unexpected-project-order");
  let i=close.i,j=close.j+2;
  while(j<parts[i].length&&!parts[i][j].trim())j+=2;
  if(j>=parts[i].length){i++;j=0;if(i>=parts.length)return finish("absent");while(j<parts[i].length&&!parts[i][j].trim())j+=2;}
  const p=parts[i];
  if(p[j]?.trim()!=="<critical>")return finish("not-adjacent");
  const rows:number[]=[];
  let end=j+2;
  for(;end<p.length;end+=2){
    const line=p[end].trim();
    if(line==="</critical>")break;
    if(!line)continue;
    if(!/^[-*]\s+/.test(line))return finish("unknown-footer");
    rows.push(end);
  }
  if(end>=p.length)return finish("unclosed-footer");
  const expected=[
    "Each response MUST advance the task; completion only stopping condition.",
    "MUST default to informed action; do not ask for confirmation when tools or repo context can answer.",
    "Before yielding, MUST verify every code change after your last edit: the cheapest checks that cover it, plus each edge case the request names. NEVER run checks while edits are still coming.",
    "A reply to a code change MUST name the checks you ran after your last edit, and their results. None? You are not done: run them, then reply."
  ];
  if(rows.length!==expected.length||rows.some((r,k)=>p[r].trim().replace(/^[-*]\s+/,"")!==expected[k]))return finish("unknown-footer");
  const prohibition=" NEVER run checks while edits are still coming.";
  p[rows[2]]=p[rows[2]].replace(prohibition,"");
  result.blocks[i]=p.join("");
  result.report.savedChars=base.join("\n").length-result.blocks.join("\n").length;
  result.report.sections.push("Project footer / Verification timing");
  d.matchedLines++;
  return finish("rewritten");
}

// Descriptive mode: a runtime-only description plus the user/project context
// the stock prompt already carries. This is additive; every existing prompt
// mode above keeps its exact verified behavior.
type DescriptiveOptions = {
  transcriptPath:string|null;
  contextAccess:"tool"|"file"|"both";
  meter:boolean;
  projectContext:boolean;
  skills:"off"|"catalog"|"full";
  skillBlocks?:string[];
  transcriptScope?:"safe"|"full";
};
type DescriptiveReport = {mode:"descriptive";status:string;keptSections:string[];originalChars:number;preparedChars:number};

const DESCRIPTIVE_PREFIX="You are a coding agent running in OMP.";
const DESCRIPTIVE_CONTEXT_TAGS=[
  "project-context","workstation","repo-rules","dir-context","workspace-tree","workspace-roots",
  "memory-context","memories","user-instructions","user-constraints","user-rules","project-rules",
  "repo-context","generic-rules","domain-rules","system-reminder","attention"
] as const;
const DESCRIPTIVE_EXTRACT_TAGS=[
  "generic-rules","domain-rules","project-context","workstation","repo-rules","dir-context","workspace-tree",
  "workspace-roots","file","memory-context","memories","user-instructions","user-constraints","user-rules",
  "project-rules","repo-context","system-reminder","attention"
] as const;
const DESCRIPTIVE_HARNESS_STARTS:Record<string,true>={
  "# Engineering":true,"### Engineering":true,"# Documentation":true,"### Documentation":true,
  "# Personality":true,"⁂ Runtime":true,"### Runtime":true,"# Runtime":true,"⁂ Tool Policy":true,
  "# Tool Policy":true,"# General":true,"# Tool I/O":true,"# Specialized Tools":true,"# Exploration":true,
  "# Separate checkouts":true,"# Delegation":true,"### Delegation":true,"## Delegation gates":true,
  "⁂ Workflow":true,"# Workflow":true,"### Workflow":true,"# 1. Before Editing":true,"# 2. Verify":true,
  "# 2. Hand-off":true,"# 3. Cleanup":true,"⁂ Delivery":true,"⁂ Critical":true,"# Internal URLs":true,
  "# Tool Inventory":true,"# Tool Commands":true,"⁂ Scratchpad":true,"# Skills & Rules":true
};
// Only the model-facing runtime, in the spirit of FreeHand's prompt.md. No
// workflow, delegation, verification or other behavioral rules belong here.
function descriptiveText(transcriptPath:string|null,contextAccess:"tool"|"file"|"both",meter:boolean,scope:"safe"|"full"="safe"):string {
  const out=[
    "You are a coding agent running in OMP. One loop sends this conversation to the model, executes the tools the model calls, and appends their results in order; the next request contains that updated conversation. Nothing else chooses the approach for you, and there is no hidden planner or separate task policy beyond that loop. The tools available are whatever is active in this session, with bash as the primary shell; call them directly when useful."
  ];
  if(contextAccess==="tool")out.push("Tool calls run when the model emits them; each result is appended with the call that produced it, so the next request sees both the call and its result. Results remain in the conversation until they are shortened, dropped, or the framework compacts them.");
  if(contextAccess!=="tool"){
    const path=typeof transcriptPath==="string"&&transcriptPath.trim()?transcriptPath.trim():"the session transcript";
    const allowed=scope==="full"?"shorten or drop tool results, omit whole tool-call groups, shorten user and assistant text, and add or move notes":"shorten or drop tool results, omit whole tool-call groups, and add notes";
    out.push(`Your editable context is stored at ${path}. The framework writes it after every turn; its instructions field describes the format. You can ${allowed}. If the file changes, your version is what gets sent on the next request. Originals are retained and can be recovered, so edits are reversible. Invalid edits are ignored${meter?" and reported in the meter line":""}. Good context management reduces overhead and removes irrelevant information so you can stay focused and do better work.`);
  }
  if(contextAccess!=="file")out.push("The freehand_context tool can inspect, shorten, drop, or recall recorded tool results.");
  if(meter)out.push("After each turn the framework appends one line with the turn number, current context size, cumulative input and output tokens including the cached share, cost when known, and elapsed time.");
  out.push("When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.");
  return out.join("\n\n");
}

// Recognize only the stock OMP main prompt: role, runtime heading and the
// policy body that follows it. A project note quoting one of these lines must
// not become a replacement target.
function descriptiveNative(text:string):boolean {
  const role=/^You are omp's trusted coding assistant\.\s*$/m.test(text);
  const runtime=/^⁂ Runtime\s*$/m.test(text);
  const policy=/^⁂ Tool Policy\s*$/m.test(text);
  return role&&runtime&&policy;
}

function descriptiveTagBlock(text:string,tag:string):{block:string|null;rest:string} {
  const pattern=new RegExp(`(^|\\r?\\n)([ \\t]*)<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>[ \\t]*\\r?(?=\\n|$)`);
  const match=pattern.exec(text);
  if(!match)return {block:null,rest:text};
  const start=match.index+(match[1]?match[1].length:0);
  return {block:text.slice(start,match.index+match[0].length).trim(),rest:(text.slice(0,start)+text.slice(match.index+match[0].length)).replace(/\n{3,}/g,"\n\n")};
}

// Keep the native header and skill-use instruction with the listing. Rules
// that follow the listing are extracted independently so skills:off does not
// remove project rules. Both the XML listing and the Markdown native template
// are recognized, matching prepareCatalog.
function descriptiveSkillsSection(text:string):{block:string|null;rest:string} {
  const lines=text.split(/\r?\n/);
  const xml=lines.findIndex(line=>line.trim()==="<skills>");
  const anchor=xml<0?lines.findIndex(line=>/^Matching skill\s*→\s*MUST read skill:\/\/\S*\s+first\.?$/.test(line.trim())):-1;
  const open=xml>=0?xml:anchor;
  if(open<0)return {block:null,rest:text};
  const prefix=lines.slice(0,open).join("\n");
  for(const tag of ["project-context","repo-rules","project-rules","user-instructions","system-reminder","file"]){
    if(prefix.lastIndexOf(`<${tag}`)>prefix.lastIndexOf(`</${tag}>`))return {block:null,rest:text};
  }
  let close=-1;
  if(xml>=0){
    for(let j=open+1;j<lines.length;j++)if(lines[j].trim()==="</skills>"){close=j;break;}
    if(close<0)return {block:null,rest:text};
  }else{
    close=anchor;
    for(let j=anchor+1;j<lines.length;j++){
      const line=lines[j].trim();
      if(!line)continue;
      if(/^[-*]\s+\S/.test(line)||/^[A-Za-z0-9_.-]+:\s+\S/.test(line)){close=j;continue;}
      break;
    }
  }
  let start=xml>=0?open:anchor;
  for(let j=start-1;j>=0&&j>=start-4;j--)if(lines[j].trim()==="# Skills & Rules"){start=j;break;}
  if(start===open&&open>0&&/^Matching skill\s*→\s*MUST read/.test(lines[open-1].trim()))start=open-1;
  const block=lines.slice(start,close+1).join("\n").trim();
  const rest=lines.slice(0,start).concat(lines.slice(close+1)).join("\n").replace(/\n{3,}/g,"\n\n");
  return {block,rest};
}

function descriptiveUserSection(text:string):{block:string|null;rest:string} {
  const match=/(^|\r?\n)#{1,2} User Instructions[ \t]*\r?(?=\n|$)/.exec(text);
  if(!match)return {block:null,rest:text};
  const start=match.index+(match[1]?match[1].length:0);
  const close=text.indexOf("</project-context>",start);
  const end=close>=0?close:text.length;
  const block=text.slice(start,end).trim();
  return {block:block||null,rest:(text.slice(0,start)+text.slice(end)).replace(/\n{3,}/g,"\n\n")};
}

function descriptiveTags(text:string):string[] {
  const out:string[]=[];
  for(const tag of DESCRIPTIVE_CONTEXT_TAGS)if(new RegExp(`<${tag}(?:\\s|>)`).test(text))out.push(tag);
  if(/<file(?:\s|>)/.test(text)&&!out.includes("repo-rules"))out.push("repo-rules");
  if(/^#{1,2} User Instructions[ \t]*\r?$/m.test(text)&&!out.includes("user-instructions"))out.push("user-instructions");
  return out;
}

function descriptiveContextBlock(text:string):boolean {
  const trimmed=text.trimStart();
  return DESCRIPTIVE_CONTEXT_TAGS.some(tag=>new RegExp(`^<${tag}(?:\\s|>)`).test(trimmed))||
    /^<file(?:\s|>)/.test(trimmed)||/^#{1,2} User Instructions[ \t]*\r?$/m.test(trimmed);
}

function descriptiveHarnessBlock(text:string):boolean {
  if(descriptiveContextBlock(text)||/<skills>/.test(text))return false;
  const first=text.trimStart().split(/\r?\n/,1)[0].trim();
  return first.startsWith("You are omp's trusted coding assistant")||DESCRIPTIVE_HARNESS_STARTS[first]===true;
}

// Native descriptive template. OMP renders this file as block 0; the per-turn
// builder still filters the blocks OMP appends. The body is plain text, so a
// stray `{{`/`{%` in an address or option is a hard error rather than silently
// turning into a template expression. The copied stock skills loop is the one
// intentional template construct, and only for full/catalog.
const DESCRIPTIVE_TEMPLATE_FILENAME = "freehand-system-prompt.md";
const STOCK_SKILLS_LOOP = `{% if skills %}
# Skills & Rules
Matching skill → MUST read skill://<name> first.
<skills>
{% for skill in skills %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
</skills>
{% endif %}`;

function templateSafe(text:string):void {
  if(/\{\{|\{%/.test(text))throw new Error("Descriptive prompt text contains template syntax ({{ or {%); refusing to bake it");
}

function descriptiveTemplateText(opts:DescriptiveOptions):string {
  if(!opts||typeof opts!=="object")throw new Error("Descriptive template options are required");
  const body=descriptiveText(opts.transcriptPath,opts.contextAccess,opts.meter,opts.transcriptScope==="full"?"full":"safe");
  templateSafe(body);
  const withSkills=opts.skills==="full"||opts.skills==="catalog";
  return withSkills?`${body}\n\n${STOCK_SKILLS_LOOP}\n`:`${body}\n`;
}

type DescriptiveTemplateWrite = {status:"written"|"unchanged";path:string;chars:number};

function writeDescriptiveTemplate(path:string,opts:DescriptiveOptions):DescriptiveTemplateWrite {
  if(typeof path!=="string"||!path.length||!isAbsolute(path))throw new Error("Template path must be absolute");
  const content=descriptiveTemplateText(opts);
  const dir=dirname(path);
  mkdirSync(dir,{recursive:true,mode:0o700});
  try {
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.isSymbolicLink())throw new Error("Refusing to write a prompt template through a non-regular path");
    if(readFileSync(path,"utf8")===content)return {status:"unchanged",path,chars:content.length};
  } catch(e:any) {
    if(e?.code!=="ENOENT")throw e;
  }
  const temp=join(dir,`.freehand-system-prompt-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp,content,{encoding:"utf8",mode:0o600,flag:"wx"});
    renameSync(temp,path);
  } finally {
    try{unlinkSync(temp);}catch(e:any){if(e?.code!=="ENOENT")throw e;}
  }
  return {status:"written",path,chars:content.length};
}

function descriptiveUnknownLabel(text:string,index:number):string {
  const tag=/<\s*([A-Za-z][\w-]*)(?:\s|>)/.exec(text);
  if(tag)return `unknown:<${tag[1]}>`;
  const heading=/^(?:#{1,6}\s+|⁂\s+)(.+)$/m.exec(text);
  if(heading)return `unknown:${heading[1].trim()}`;
  return `unknown-block-${index+1}`;
}

// Remove only the stock project footer. User-authored <critical> content is
// left intact because it does not carry the native verification footer lines.
function descriptiveCriticalFree(text:string):string {
  const without=text.replace(/<critical>([\s\S]*?)<\/critical>/g,(all,body)=>
    /Each response MUST advance the task|Before yielding, MUST verify every code change|A reply to a code change MUST name the checks/i.test(body)?"":all
  );
  return without.replace(/(^|\r?\n)⁂ Critical[ \t]*\r?(?=\n|$)/g,"$1").trim();
}

function descriptiveSkillRegistry(blocks:string[]):SkillRow[] {
  const rows:SkillRow[]=[],seen=new Set<string>();
  for(const block of blocks)for(const line of block.split(/\r?\n/)){
    const match=/^\s*(?:[-*]\s+)?([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
    if(!match||seen.has(match[1]))continue;
    seen.add(match[1]);rows.push({name:match[1],description:match[2]});
  }
  return rows;
}

function descriptiveSkillLines(blocks:string[]):boolean {
  const lines=blocks.flatMap(block=>block.split(/\r?\n/)).map(line=>line.trim()).filter(Boolean);
  return lines.length>0&&lines.every(line=>/^[-*]?\s*[A-Za-z0-9_.-]+:\s+\S/.test(line));
}

function descriptiveSkillSource(blocks:string[]):string[] {
  if(blocks.some(block=>/<skills>/.test(block)))return blocks.slice();
  const rows=blocks.flatMap(block=>block.split(/\r?\n/)).map(line=>line.trim()).filter(Boolean).map(line=>/^[-*]\s+/.test(line)?line:`- ${line}`);
  return rows.length?[`<skills>\n${rows.join("\n")}\n</skills>`]:[];
}

// skillBlocks may be full prompt blocks (XML or Markdown) or plain
// "name: description" registry rows. Catalog mode uses row-shaped input as the
// verified registry for the base skills section, and wraps row-only input into
// a listing when the base carries no section.
function descriptiveSkills(sections:string[],supplied:string[]|undefined,mode:"off"|"catalog"|"full"):{blocks:string[];status:string} {
  if(mode==="off")return {blocks:[],status:"skills-off"};
  const original=sections.filter(section=>typeof section==="string"&&section.trim());
  const extra=Array.isArray(supplied)?supplied.filter(section=>typeof section==="string"&&section.trim()):[];
  if(mode==="full"){
    // The host's own listing wins; supplied rows only stand in when it is absent.
    const blocks=original.length?original:descriptiveSkillLines(extra)?descriptiveSkillSource(extra):extra;
    return {blocks,status:blocks.length?"skills-full":"skills-absent"};
  }
  let source=original;
  let registry:SkillRow[]=[];
  if(extra.length){
    if(descriptiveSkillLines(extra)){
      registry=descriptiveSkillRegistry(extra);
      if(!source.length)source=descriptiveSkillSource(extra);
    }else{
      source=extra;
      registry=descriptiveSkillRegistry(extra);
    }
  }
  if(!source.length)return {blocks:[],status:"skills-absent"};
  if(!registry.length)registry=descriptiveSkillRegistry(source);
  if(!registry.length)return {blocks:source,status:"catalog-fallback:empty-registry"};
  const prepared=prepareCatalog(source,registry);
  if(prepared.status!=="prepared")return {blocks:source,status:`catalog-fallback:${prepared.status}`};
  return {blocks:prepared.blocks,status:"skills-catalog"};
}

// Apply the residual semantics to blocks that are not the stock base: extract
// project context, strip only the stock critical footer, drop known harness
// blocks, compress skills in catalog mode, and keep unrecognized extension
// blocks. `offsets` preserves the original block number for unknown labels.
function descriptiveResidualBlocks(blocks:string[],opts:DescriptiveOptions,kept:string[],offsets:number[]):string[] {
  const out:string[]=[];
  for(let n=0;n<blocks.length;n++){
    let block=blocks[n];
    const skills=descriptiveSkillsSection(block);
    if(skills.block){
      const result=descriptiveSkills([skills.block],opts.skillBlocks,opts.skills);
      for(const skillBlock of result.blocks){
        const clean=skillBlock.trim();
        if(!clean)continue;
        out.push(clean);
        if(!kept.includes("skills"))kept.push("skills");
      }
      block=skills.rest;
    }
    for(const tag of DESCRIPTIVE_EXTRACT_TAGS){
      const taken=descriptiveTagBlock(block,tag);
      if(!taken.block)continue;
      block=taken.rest;
      if(!opts.projectContext)continue;
      const text=descriptiveCriticalFree(taken.block);
      if(!text)continue;
      out.push(text);
      for(const found of descriptiveTags(taken.block))if(!kept.includes(found))kept.push(found);
    }
    block=descriptiveCriticalFree(block);
    if(!block.trim())continue;
    if(descriptiveContextBlock(block)){
      if(opts.projectContext){
        out.push(descriptiveCriticalFree(block));
        for(const found of descriptiveTags(block))if(!kept.includes(found))kept.push(found);
      }
      continue;
    }
    if(descriptiveHarnessBlock(block))continue;
    out.push(block);
    const label=descriptiveUnknownLabel(block,offsets[n]??n);
    if(!kept.includes(label))kept.push(label);
  }
  return out;
}

function buildDescriptivePrompt(base:string[],opts:DescriptiveOptions):{blocks:string[];report:DescriptiveReport} {
  const originalChars=Array.isArray(base)&&base.every(block=>typeof block==="string")?base.join("\n").length:0;
  const fallback=(status:string):{blocks:string[];report:DescriptiveReport}=>({
    blocks:Array.isArray(base)?base:[],
    report:{mode:"descriptive",status,keptSections:[],originalChars,preparedChars:originalChars}
  });
  try{
    if(!Array.isArray(base)||base.some(block=>typeof block!=="string"))return fallback("invalid-base");
    if(!opts||typeof opts!=="object")return fallback("invalid-options");
    if(opts.contextAccess!=="tool"&&opts.contextAccess!=="file"&&opts.contextAccess!=="both")return fallback("invalid-context-access");
    if(opts.skills!=="off"&&opts.skills!=="catalog"&&opts.skills!=="full")return fallback("invalid-skills-mode");
    if(typeof opts.meter!=="boolean"||typeof opts.projectContext!=="boolean")return fallback("invalid-options");
    if(opts.transcriptPath!==null&&typeof opts.transcriptPath!=="string")return fallback("invalid-transcript-path");
    if(opts.skillBlocks!==undefined&&(!Array.isArray(opts.skillBlocks)||opts.skillBlocks.some(block=>typeof block!=="string")))return fallback("invalid-skill-blocks");
    if(!base.length||!base.some(block=>block.trim()))return fallback("empty-base");
    if(base[0].trimStart().startsWith(DESCRIPTIVE_PREFIX)){
      const kept:string[]=[];
      const out:string[]=[base[0]];
      const expected=descriptiveText(opts.transcriptPath,opts.contextAccess,opts.meter,opts.transcriptScope==="full"?"full":"safe");
      // OMP renders the copied skills loop into block 0. Keep the body exact and
      const head=base[0].replace(/\r\n/g,"\n").trimStart();
      if(head.startsWith(expected)){
        const tail=head.slice(expected.length).trim();
        if(tail){
          out[0]=expected;
          out.push(...descriptiveResidualBlocks([tail],opts,kept,[0]));
        }
      }
      out.push(...descriptiveResidualBlocks(base.slice(1),opts,kept,base.map((_,index)=>index).slice(1)));
      return {blocks:out,report:{mode:"descriptive",status:"already-descriptive",keptSections:kept,originalChars,preparedChars:out.join("\n").length}};
    }
    const candidates=base.map((block,index)=>({block,index})).filter(({block})=>descriptiveNative(block));
    if(!candidates.length)return fallback("native-prompt-not-found");
    if(candidates.length>1)return fallback("ambiguous-native-prompt");

    const stockIndex=candidates[0].index;
    let stock=base[stockIndex];
    const skillSections:string[]=[];
    const stockSkills=descriptiveSkillsSection(stock);
    if(stockSkills.block){skillSections.push(stockSkills.block);stock=stockSkills.rest;}
    const contextPieces:Array<{text:string;tags:string[]}>=[];
    for(const tag of DESCRIPTIVE_EXTRACT_TAGS){
      const taken=descriptiveTagBlock(stock,tag);
      if(!taken.block)continue;
      stock=taken.rest;
      if(opts.projectContext){
        const text=descriptiveCriticalFree(taken.block);
        if(text)contextPieces.push({text,tags:descriptiveTags(taken.block)});
      }
    }
    const userTake=descriptiveUserSection(stock);
    if(userTake.block){
      stock=userTake.rest;
      if(opts.projectContext){
        const text=descriptiveCriticalFree(userTake.block);
        if(text)contextPieces.push({text,tags:descriptiveTags(userTake.block)});
      }
    }

    const cleaned=base.map((block,index)=>{
      if(index===stockIndex)return "";
      const skills=descriptiveSkillsSection(block);
      if(skills.block){skillSections.push(skills.block);return skills.rest;}
      return block;
    });
    const skillResult=descriptiveSkills(skillSections,opts.skillBlocks,opts.skills);
    const out:string[]=[descriptiveText(opts.transcriptPath,opts.contextAccess,opts.meter,opts.transcriptScope==="full"?"full":"safe")];
    const kept:string[]=[];
    const add=(text:string,tags:string[]=[])=>{
      const clean=text.trim();
      if(!clean)return;
      out.push(clean);
      for(const tag of tags)if(!kept.includes(tag))kept.push(tag);
    };
    for(let i=0;i<base.length;i++){
      if(i===stockIndex){
        for(const piece of contextPieces)add(piece.text,piece.tags);
        for(const block of skillResult.blocks)add(block,["skills"]);
        continue;
      }
      let block=cleaned[i];
      for(const tag of DESCRIPTIVE_EXTRACT_TAGS){
        const taken=descriptiveTagBlock(block,tag);
        if(!taken.block)continue;
        block=taken.rest;
        if(opts.projectContext){
          const text=descriptiveCriticalFree(taken.block);
          if(text)add(text,descriptiveTags(taken.block));
        }
      }
      block=descriptiveCriticalFree(block);
      if(!block.trim())continue;
      if(descriptiveContextBlock(block)){
        if(opts.projectContext)add(descriptiveCriticalFree(block),descriptiveTags(block));
        continue;
      }
      if(descriptiveHarnessBlock(block))continue;
      add(block,[descriptiveUnknownLabel(block,i)]);
    }
    const status=skillResult.status.startsWith("catalog-fallback")?"prepared-catalog-fallback":"prepared";
    return {blocks:out,report:{mode:"descriptive",status,keptSections:kept,originalChars,preparedChars:out.join("\n").length}};
  }catch{
    return fallback("internal-error");
  }
}

// Fixed, read-only settings registry queries. Do not enumerate settings or
// return credentials, arbitrary objects, rule content, or user prompt text.

// ---- interventions.ts ----


const INTERVENTION_SETTINGS = [
  "advisor.enabled", "advisor.reviewMode", "advisor.reviewInterval", "advisor.syncBacklog", "advisor.continueSeverity",
  "todo.reminders", "todo.midRunNudges", "todo.remindersMax",
  "ttsr.enabled", "ttsr.interruptMode", "ttsr.judge", "ttsr.contextMode", "ttsr.builtinRules",
  "autolearn.enabled", "autolearn.autoContinue", "ratchet.enabled"
] as const;
function readInterventionSettings(scope:unknown,lookup:(id:string)=>any) {
  const settings:Record<string,unknown>={};
  for(const id of INTERVENTION_SETTINGS) {
    let provenance:string|null=null;
    try {
      const handle=lookup(id);
      if(!handle){settings[id]={status:"unknown-setting"};continue;}
      if(typeof handle.get!=="function"){settings[id]={status:"unavailable"};continue;}
      const source=typeof handle.provenance==="function"?handle.provenance(scope):null;
      provenance=typeof source==="string"&&["env","runtime","overlay","project","global","default"].includes(source)?source:null;
      const v=handle.get(scope);
      if(v===null||v===undefined){settings[id]={status:"unset",provenance};continue;}
      const value=typeof v==="boolean"||(typeof v==="number"&&Number.isFinite(v))||(typeof v==="string"&&v.length<=80&&/^[a-zA-Z0-9._:/-]+$/.test(v))?v:null;
      settings[id]=value===null?{status:"unavailable",provenance}:{status:"read",value,provenance};
    } catch {settings[id]={status:"unavailable",provenance};}
  }
  return settings;
}

// ---- native.ts ----

// Session-only native setting overrides via OMP's runtime settings registry.
// The plugin entry (index.ts) passes the host's setting handles in, imported
// statically so OMP maps them to its live modules; core and the Node tests stay
// free of the host package. A missing registry is reported through the plugin's
// status/doctor surfaces and never thrown into a hook.
//
// Each override is tracked per session. Before the first write to a setting the
// adapter captures its provenance (config/settings.ts getProvenance): a prior
// runtime override is remembered and restored on clear, otherwise the runtime
// layer entry is removed, revealing the persisted/default value underneath.

type RemindersMode = "native" | "off";
type TtsrMode = "native" | "off";
type IntentTracingMode = "native" | "off";
type BashOutputMode = "native" | "raw";
type AutoPruneMode = "native" | "off";

type PromptTemplateBinding = { pattern: string; path: string };

type NativeState = {
  profile: string;
  compactionMode: string;
  compactionReserve: number;
  skillMode: string;
  reminders: RemindersMode;
  ttsr?: TtsrMode;
  intentTracing?: IntentTracingMode;
  bashOutput?: BashOutputMode;
  autoPrune?: AutoPruneMode;
  /** Session-only `systemPromptTemplates` entry for descriptive mode. */
  promptTemplate?: PromptTemplateBinding | null;
};
type NativeCompactionReport = {
  mode: "last-resort" | "freehand";
  window: number | null;
  thresholdTokens: number | null;
  fallback: boolean;
  note?: string;
};

type NativeSyncReport = {
  available: boolean;
  reason?: string;
  applied: string[];
  cleared: string[];
  compaction?: NativeCompactionReport;
};

type TranscriptLocation = {
  path: string;
  location: "native" | "temp";
  /** What the prompt should name for the model (local:// for native artifacts, else the file path). */
  address: string;
  root: string | null;
};

type NativeAdapter = {
  sync(ctx: NativeContext, state: NativeState): Promise<NativeSyncReport>;
  clear(ctx: NativeContext): Promise<string[]>;
  isolate(ctx: NativeContext): Promise<{restored: string[]; promptAffected: boolean}>;
  resolveTranscript(ctx: NativeContext, sessionId: string): Promise<TranscriptLocation>;
};

// Subagents can share their parent's local:// root, so each in-scope subagent
// gets its own file names there (`freehand-transcript.<agent>.json`).
function sessionFileName(ctx: NativeContext, file: string): string {
  if (ctx.agent?.kind !== "sub") return file;
  const tag = String(ctx.agent.id ?? ctx.agent.name ?? "sub").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "sub";
  const dot = file.lastIndexOf(".");
  return dot > 0 ? `${file.slice(0, dot)}.${tag}${file.slice(dot)}` : `${file}.${tag}`;
}

type NativeContext = {
  cwd?: string;
  sessionManager?: {
    getSessionId?(): string | null;
    getArtifactsDir?(): string | null;
  };
  localProtocolOptions?: {
    getArtifactsDir?(): string | null;
    getSessionId?(): string | null;
  };
  model?: { contextWindow?: unknown };
  getContextBreakdown?(): Promise<{ contextWindow?: unknown } | null | undefined>;
  agent?: { kind?: string; id?: string; name?: string };
};

type AnyHandle = {
  id?: string;
  override(settings: ScopedSettings, value: unknown): void;
  get?(settings: ScopedSettings): unknown;
  provenance?(settings: ScopedSettings): string;
};

type ScopedSettings = {
  overlayParent?(): ScopedSettings | null | undefined;
  getProvenance?(handle: AnyHandle): string | undefined;
};

type HostHandles = {
  findScopedSettings(cwd?: string): ScopedSettings | null | undefined;
  compactionThresholdPercent?: AnyHandle;
  compactionIdleEnabled?: AnyHandle;
  compactionThresholdTokens?: AnyHandle;
  compactionModelThresholdsEnabled?: AnyHandle;
  compactionModelThresholds?: AnyHandle;
  compactionSupersedeReads?: AnyHandle;
  compactionDropUseless?: AnyHandle;
  ttsrEnabled?: AnyHandle;
  intentTracing?: AnyHandle;
  outputMaxColumns?: AnyHandle;
  shellMinimizerEnabled?: AnyHandle;
  todoMidRunNudges?: AnyHandle;
  cacheWarmingStrategy?: AnyHandle;
  skillful?: AnyHandle;
  todoReminders?: AnyHandle;
  systemPromptTemplates?: AnyHandle;
  resolveLocalRoot?: (options: { getArtifactsDir?: () => string | null; getSessionId?: () => string | null }, platform?: string) => string;
};

type HostLoader = () => Promise<HostHandles | null>;

// OMP session/internal-urls/local-root.ts: the last segment of a session's local:// root.
const LOCAL_ROOT_DIR = "local";
// The transcript file inside the local root; addressable as local://freehand-transcript.json.
// The transcript file inside the local root; addressable as local://freehand-transcript.json.
const TRANSCRIPT_FILENAME = "freehand-transcript.json";
// OMP session/settings.ts `cfgSystemPromptTemplates`: model-selector substring -> absolute template path.
const TEMPLATE_SETTING = "systemPromptTemplates";
// resolveThresholdTokens clamps a configured percentage to 1-99; the setting itself
// is a plain number (default -1). The plugin's 50-99 reserve fits this range.
const MIN_PERCENT = 1;
const MAX_PERCENT = 99;
// FreeHand compacts at contextWindow - 16384 tokens. A known window becomes a
// fixed token threshold (it outranks percent in OMP); otherwise the adapter
// keeps last-resort behavior and reports the fallback.
const FREEHAND_COMPACTION_BUFFER = 16384;

function clampReserve(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 95;
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, n));
}

// The plugin entry (index.ts) supplies host handles through static imports,
// which OMP maps to its live modules; without them native overrides are off.
async function loadHost(): Promise<HostHandles | null> {
  throw new Error("host handles were not provided by the plugin entry");
}
const positiveWindow = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

// ctx.model.contextWindow first; otherwise the host's context breakdown. Re-read
// on every sync so a model change recomputes the fixed threshold.
async function contextWindowOf(ctx: NativeContext): Promise<number | null> {
  const direct = ctx.model?.contextWindow;
  if (positiveWindow(direct)) return direct;
  try {
    const breakdown = await ctx.getContextBreakdown?.();
    const window = breakdown && typeof breakdown === "object" ? breakdown.contextWindow : undefined;
    if (positiveWindow(window)) return window;
  } catch {
    /* unknown */
  }
  return null;
}

type OverrideRecord = { handle: AnyHandle; hadPriorRuntime: boolean; priorValue: unknown; isolated?: boolean };
type BaselineRecord = { handle: AnyHandle; value: unknown };
// Baselines are keyed by the settings object the override was applied to, so a
// different adapter/session can find ancestor overrides through overlayParent.
const overrideBaselines = new WeakMap<object, Map<string, BaselineRecord>>();

// An empty systemPromptTemplates file makes OMP keep its bundled prompt (it logs
// a warning and falls back); used to shadow an inherited descriptive template.
let stockTemplate: string | undefined;
function stockTemplatePath(): string {
  if (stockTemplate) return stockTemplate;
  const dir = join(tmpdir(), "omp-freehand");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "stock-system-prompt.md");
  writeFileSync(path, "\n");
  stockTemplate = path;
  return path;
}

type TemplateInjection = PromptTemplateBinding & {
  /** Effective entry this session replaced, restored while the pattern moves. */
  prior: string | undefined;
  /** Last record written; used only when the host handle cannot be read. */
  last: Record<string, string>;
};

function asTemplateRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [pattern, path] of Object.entries(value as Record<string, unknown>)) {
    if (typeof path === "string") out[pattern] = path;
  }
  return out;
}

function createNativeAdapter(options: { loadHost?: HostLoader } = {}): NativeAdapter {
  const templates = new Map<string, TemplateInjection>();
  const loader = options.loadHost ?? loadHost;
  let host: HostHandles | null | undefined; // undefined = not loaded yet
  let loading: Promise<HostHandles | null> | null = null;
  let reason: string | undefined;
  const sessions = new Map<string, Map<string, OverrideRecord>>();

  const ensure = async (): Promise<HostHandles | null> => {
    if (host !== undefined) return host;
    if (!loading) {
      loading = (async () => {
        try {
          const loaded = await loader();
          if (!loaded || typeof loaded.findScopedSettings !== "function") {
            reason = "Native settings registry is unavailable in this host.";
            host = null;
          } else {
            host = loaded;
            reason = undefined;
          }
        } catch (e) {
          reason = `Native settings modules are unavailable: ${String(e)}`;
          host = null;
        }
        return host;
      })();
    }
    return loading;
  };

  const keyFor = (ctx: NativeContext): string => {
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (typeof id === "string" && id) return id;
    } catch {
      /* fall through */
    }
    const cwd = typeof ctx.cwd === "string" ? ctx.cwd : "";
    return cwd || "default";
  };

  const settingsFor = (h: HostHandles, ctx: NativeContext): ScopedSettings | null => {
    try {
      return h.findScopedSettings(ctx.cwd) ?? null;
    } catch {
      return null;
    }
  };

  const applyKey = (
    settings: ScopedSettings,
    records: Map<string, OverrideRecord>,
    id: string,
    handle: AnyHandle | undefined,
    value: unknown,
    applied: string[],
  ): void => {
    if (!handle || typeof handle.override !== "function") return;
    try {
      const existing = records.get(id);
      if (!existing) {
        // First write for this session: remember a prior runtime override so
        // clearing does not delete someone else's session-only value.
        let hadPriorRuntime = false;
        let priorValue: unknown;
        try {
          const provenance =
            typeof handle.provenance === "function"
              ? handle.provenance(settings)
              : typeof settings.getProvenance === "function"
                ? settings.getProvenance(handle)
                : undefined;
          if (provenance === "runtime") {
            hadPriorRuntime = true;
            priorValue = handle.get?.(settings);
          }
        } catch {
          /* treat as no prior runtime override */
        }
        let baselineValue: unknown;
        try { baselineValue = handle.get?.(settings); } catch { baselineValue = undefined; }
        let storedBaselines = overrideBaselines.get(settings);
        if (!storedBaselines) {
          storedBaselines = new Map();
          overrideBaselines.set(settings, storedBaselines);
        }
        if (!storedBaselines.has(id)) storedBaselines.set(id, { handle, value: baselineValue });
        handle.override(settings, value);
        records.set(id, { handle, hadPriorRuntime, priorValue });
      } else {
        handle.override(settings, value);
      }
      if (!applied.includes(id)) applied.push(id);
    } catch (e) {
      reason = `Could not override ${id}: ${String(e)}`;
    }
  };

  const restoreKey = (
    settings: ScopedSettings,
    records: Map<string, OverrideRecord>,
    id: string,
    cleared: string[],
  ): void => {
    const rec = records.get(id);
    if (!rec) return;
    try {
      if (rec.hadPriorRuntime) rec.handle.override(settings, rec.priorValue);
      else rec.handle.override(settings, undefined);
    } catch {
      /* best effort; never throw into a hook */
    }
    records.delete(id);
    const baselines = overrideBaselines.get(settings);
    if (baselines) {
      baselines.delete(id);
      if (!baselines.size) overrideBaselines.delete(settings);
    }
    if (!cleared.includes(id)) cleared.push(id);
  };

  // Merge our one model pattern into the CURRENT effective record so entries
  // configured elsewhere survive. A model change restores the entry the prior
  // pattern replaced before writing the new one; clearing uses restoreKey's
  // provenance-aware path and restores the whole prior record.
  const mergeTemplate = (
    h: HostHandles,
    settings: ScopedSettings,
    key: string,
    binding: PromptTemplateBinding,
  ): Record<string, string> | null => {
    const handle = h.systemPromptTemplates;
    if (!handle || typeof handle.override !== "function") {
      reason = "systemPromptTemplates is unavailable in this host.";
      return null;
    }
    const previous = templates.get(key);
    let current: Record<string, string> = {};
    try {
      current = asTemplateRecord(handle.get?.(settings)) ?? (previous ? { ...previous.last } : {});
    } catch {
      current = previous ? { ...previous.last } : {};
    }
    if (previous) {
      const currentPath = current[previous.pattern];
      if (currentPath === undefined || currentPath === previous.path) {
        if (previous.prior !== undefined) current[previous.pattern] = previous.prior;
        else delete current[previous.pattern];
      }
    }
    const prior = current[binding.pattern];
    current[binding.pattern] = binding.path;
    templates.set(key, { ...binding, prior, last: { ...current } });
    return current;
  };

  const sync = async (ctx: NativeContext, state: NativeState): Promise<NativeSyncReport> => {
    const h = await ensure();
    if (!h) return { available: false, reason, applied: [], cleared: [] };
    const settings = settingsFor(h, ctx);
    if (!settings) {
      return {
        available: false,
        reason: "No scoped native settings are available for this session.",
        applied: [],
        cleared: [],
      };
    }
    const key = keyFor(ctx);
    let records = sessions.get(key);
    if (!records) {
      records = new Map();
      sessions.set(key, records);
    }
    const applied: string[] = [];
    const cleared: string[] = [];
    const desired = new Map<string, { handle: AnyHandle | undefined; value: unknown }>();

    const notes: string[] = [];
    let compactionReport: NativeCompactionReport | undefined;

    if (state.profile !== "off") {
      const mode = state.compactionMode;
      if (mode === "last-resort" || mode === "freehand") {
        let window: number | null = null;
        let thresholdTokens: number | null = null;
        let fallback = mode === "last-resort";
        if (mode === "freehand") {
          window = await contextWindowOf(ctx);
          if (window !== null && window > FREEHAND_COMPACTION_BUFFER) {
            thresholdTokens = window - FREEHAND_COMPACTION_BUFFER;
            // Fixed tokens outrank percent in OMP (agent-core compaction.ts).
            desired.set("compaction.thresholdTokens", {
              handle: h.compactionThresholdTokens,
              value: thresholdTokens,
            });
          } else {
            fallback = true;
            notes.push(
              window === null
                ? "FreeHand compaction: context window unknown; using last-resort percent threshold."
                : `FreeHand compaction: context window ${window} is too small; using last-resort percent threshold.`,
            );
          }
        }
        if (fallback) {
          // Raise OMP's native threshold to the reserve and disable idle compaction.
          // Manual /compact and overflow recovery stay native: enabled is untouched.
          desired.set("compaction.thresholdPercent", {
            handle: h.compactionThresholdPercent,
            value: clampReserve(state.compactionReserve),
          });
          // A pre-existing fixed token limit outranks the percentage; neutralize it.
          try {
            const tokens = h.compactionThresholdTokens?.get?.(settings);
            if (typeof tokens === "number" && tokens > 0) {
              desired.set("compaction.thresholdTokens", { handle: h.compactionThresholdTokens, value: -1 });
            }
          } catch {
            /* leave a fixed limit in place if it cannot be read */
          }
        }
        desired.set("compaction.idleEnabled", { handle: h.compactionIdleEnabled, value: false });
        // Per-model entries outrank both fields; disable them for this session
        // only when they exist and are enabled.
        try {
          const enabled = h.compactionModelThresholdsEnabled?.get?.(settings);
          const thresholds = h.compactionModelThresholds?.get?.(settings);
          const hasEntries =
            !!thresholds && typeof thresholds === "object" && Object.keys(thresholds as object).length > 0;
          if (enabled === true && hasEntries) {
            desired.set("compaction.modelThresholdsEnabled", {
              handle: h.compactionModelThresholdsEnabled,
              value: false,
            });
          }
        } catch {
          /* leave model entries in place if they cannot be read */
        }
        // Auto cache warming may compact the history to bridge a long tool call,
        // bypassing both explicit modes; keepalive never does.
        desired.set("providers.cacheWarmingStrategy", { handle: h.cacheWarmingStrategy, value: "keepalive" });
        compactionReport = {
          window,
          thresholdTokens,
          mode: mode as "last-resort" | "freehand",
          fallback,
          ...(notes.length ? { note: notes.join(" ") } : {}),
        };
      }
      if (state.promptTemplate && state.promptTemplate.pattern && state.promptTemplate.path) {
        const value = mergeTemplate(h, settings, key, state.promptTemplate);
        if (value) desired.set(TEMPLATE_SETTING, { handle: h.systemPromptTemplates, value });
      }
      // OMP has no catalog mode; only "off" needs a native override. The plugin
      // keeps its own catalog/full prompt handling for the other modes.
      if (state.skillMode === "off") desired.set("skillful", { handle: h.skillful, value: false });
      if (state.reminders === "off") {
        desired.set("todo.reminders", { handle: h.todoReminders, value: false });
        // OMP's own description says reminders=off also disables mid-run nudges,
        // but the two settings are independent; pin the nudge mode too.
        desired.set("todo.midRunNudges", { handle: h.todoMidRunNudges, value: "off" });
      }
      if (state.ttsr === "off") desired.set("ttsr.enabled", { handle: h.ttsrEnabled, value: false });
      if (state.intentTracing === "off")
        desired.set("tools.intentTracing", { handle: h.intentTracing, value: false });
      if (state.bashOutput === "raw") {
        // 0 disables the per-line cap; the shell minimizer is a separate stage.
        desired.set("tools.outputMaxColumns", { handle: h.outputMaxColumns, value: 0 });
        desired.set("shellMinimizer.enabled", { handle: h.shellMinimizerEnabled, value: false });
      }
      if (state.autoPrune === "off") {
        desired.set("compaction.supersedeReads", { handle: h.compactionSupersedeReads, value: false });
        desired.set("compaction.dropUseless", { handle: h.compactionDropUseless, value: false });
      }
    }
    for (const id of [...records.keys()]) if (!desired.has(id)) restoreKey(settings, records, id, cleared);
    if (!desired.has(TEMPLATE_SETTING)) templates.delete(key);
    for (const [id, row] of desired) applyKey(settings, records, id, row.handle, row.value, applied);
    return {
      available: true,
      ...(reason || notes.length ? { reason: [reason, ...notes].filter(Boolean).join(" ") } : {}),
      applied,
      cleared,
      ...(compactionReport ? { compaction: compactionReport } : {}),
    };
  };

  const clear = async (ctx: NativeContext): Promise<string[]> => {
    const h = await ensure();
    if (!h) return [];
    const settings = settingsFor(h, ctx);
    const key = keyFor(ctx);
    const records = sessions.get(key);
    const cleared: string[] = [];
    if (records && settings) for (const id of [...records.keys()]) restoreKey(settings, records, id, cleared);
    sessions.delete(key);
    templates.delete(key);
    return cleared;
  };

  const isolate = async (ctx: NativeContext): Promise<{ restored: string[]; promptAffected: boolean }> => {
    const h = await ensure();
    if (!h) return { restored: [], promptAffected: false };
    const settings = settingsFor(h, ctx);
    if (!settings) return { restored: [], promptAffected: false };
    const key = keyFor(ctx);
    let records = sessions.get(key);
    if (!records) {
      records = new Map();
      sessions.set(key, records);
    }
    const restored: string[] = [];
    const seen = new Set<string>();
    const visited = new Set<object>();
    let ancestor: ScopedSettings | null | undefined;
    try { ancestor = settings.overlayParent?.() ?? null; } catch { ancestor = null; }
    while (ancestor && typeof ancestor === "object" && !visited.has(ancestor)) {
      visited.add(ancestor);
      const baselines = overrideBaselines.get(ancestor);
      if (baselines) for (const [id, baseline] of baselines) {
        if (seen.has(id) || records.has(id)) continue;
        try {
          let value = baseline.value;
          if (id === TEMPLATE_SETTING) {
            // Record settings deep-merge across overlay layers, so restoring the
            // baseline record cannot remove the inherited model pattern. Point each
            // pattern the ancestor added at its baseline file, or at an empty file:
            // OMP then keeps its bundled prompt (system-prompt.ts:815-838).
            const before = asTemplateRecord(baseline.value) ?? {};
            const now = asTemplateRecord(baseline.handle.get?.(settings)) ?? {};
            const patch: Record<string, string> = {};
            for (const [pattern, path] of Object.entries(now)) {
              if (before[pattern] === path) continue;
              patch[pattern] = before[pattern] ?? stockTemplatePath();
            }
            value = patch;
          }
          baseline.handle.override(settings, value);
          records.set(id, { handle: baseline.handle, hadPriorRuntime: false, priorValue: undefined, isolated: true });
          restored.push(id);
          seen.add(id);
        } catch (e) {
          reason = `Could not isolate ${id}: ${String(e)}`;
        }
      }
      try { ancestor = ancestor.overlayParent?.() ?? null; } catch { ancestor = null; }
    }
    return { restored, promptAffected: restored.includes(TEMPLATE_SETTING) || restored.includes("skillful") };
  };

  const resolveTranscript = async (ctx: NativeContext, sessionId: string): Promise<TranscriptLocation> => {
    const h = await ensure();
    let artifactsDir: string | null = null;
    try {
      const options = ctx.localProtocolOptions;
      if (options && typeof options.getArtifactsDir === "function") artifactsDir = options.getArtifactsDir() ?? null;
      else if (typeof ctx.sessionManager?.getArtifactsDir === "function")
        artifactsDir = ctx.sessionManager.getArtifactsDir() ?? null;
    } catch {
      artifactsDir = null;
    }
    // No native artifacts dir (e.g. --no-session): keep the old temp location.
    if (!artifactsDir) {
      const path = transcriptPathFor(sessionId);
      return { path, location: "temp", address: path, root: null };
    }
    // Prefer OMP's own resolver (it repeats the Windows long-path fallback);
    // mirror its artifacts/local root when the host module is unavailable.
    let root: string | null = null;
    if (h?.resolveLocalRoot) {
      try {
        const options =
          ctx.localProtocolOptions ?? { getArtifactsDir: () => artifactsDir, getSessionId: () => sessionId };
        root = h.resolveLocalRoot(options);
      } catch {
        root = null;
      }
    }
    if (!root) root = join(artifactsDir, LOCAL_ROOT_DIR);
    const file = sessionFileName(ctx, TRANSCRIPT_FILENAME);
    return {
      path: join(root, file),
      location: "native",
      address: `local://${file}`,
      root,
    };
  };

  return { sync, clear, isolate, resolveTranscript };
}

// ---- core.ts ----

// OMP's own APIs, passed in by the plugin entry (index.ts) through static
// imports that OMP maps to its live modules. Absent in tests and old hosts.
type FreehandHost = PluginSettingsApi & {
  getAgentDir?: () => unknown;
  lookup?: Parameters<typeof readInterventionSettings>[1];
  findScopedSettings?: (cwd?: string) => unknown;
};
let liveAgentScope:string|null=null;
let liveModelRules:string|null=null;
function freehand(pi: ExtensionAPI, options: {nativeSettings?:boolean;readSettings?:(name:string,cwd:string)=>Promise<unknown>;writeSetting?:NativeSettingWriter;resolvePath?:typeof resolveProfilePath;nativeAdapter?:()=>NativeAdapter;host?:FreehandHost} = {}) {
  if(typeof pi?.on!=="function"||typeof pi?.registerCommand!=="function"||typeof pi?.registerTool!=="function"||typeof pi?.getActiveTools!=="function"||typeof pi?.setActiveTools!=="function"||!pi.zod)return;
  let registeredLoadMode:"essential"|"discoverable"="essential";
  const z = pi.zod;
  type AgentContext = {agent?:{kind?:string;name?:string};sessionManager?:{getSessionId?():string|null}};
  const states = new Map<string, State>();
  const sessionAgents = new Map<string,{kind?:string;name?:string}>();
  // Sessions Freehand stays out of (stock preset), with the settings read at start.
  const isolatedSessions = new Map<string,SettingsSnapshot|undefined>();
  const isolatedPrompts = new Set<string>();
  const native = options.nativeAdapter?.() ?? createNativeAdapter();
  let registered = false;
  const isMainAgent = (ctx:AgentContext|undefined) => ctx?.agent?.kind === "main";
  const get = (ctx: AgentContext | undefined) => {
    const id = ctx?.sessionManager?.getSessionId?.();
    if(!id) return undefined;
    const known = sessionAgents.get(id);
    if(!known || known.kind !== ctx?.agent?.kind) return undefined;
    const name = typeof ctx?.agent?.name === "string" ? ctx.agent.name.trim().toLowerCase() : undefined;
    if(known.kind === "sub" && known.name !== name) return undefined;
    return states.get(id);
  };
  // Session-only preset chosen with /freehand preset; beats agent and model rules.
  const sessionPresets = new Map<string,RulePreset>();
  function agentScopeText(prefs?:NativePreferences):string {
    if(liveAgentScope) return liveAgentScope;
    const configured = prefs?.agents;
    return typeof configured === "string" ? configured : "main";
  }
  function effectiveAgentScope(prefs?:NativePreferences):AgentScope {
    const parsed = parseAgentScope(agentScopeText(prefs));
    return "error" in parsed ? {main:true,all:false,names:[],presets:{}} : parsed;
  }
  function effectiveModelRules(prefs?:NativePreferences):ModelRule[] {
    const parsed = parseModelRules(liveModelRules ?? (typeof prefs?.models === "string" ? prefs.models : ""));
    return "error" in parsed ? [] : parsed;
  }
  const agentScopeLabel = formatAgentScope;
  const modelRulesLabel = (rules:ModelRule[]) => rules.map(rule=>`${rule.pattern}=${rule.preset}`).join(",") || "none";
  // The preset this session should run with its current agent and model.
  function targetPreset(ctx:any,prefs?:NativePreferences):PresetTarget {
    const forced=sessionPresets.get(ctx?.sessionManager?.getSessionId?.());
    if(forced) return {preset:forced,source:"session"};
    return sessionPreset(effectiveAgentScope(prefs),effectiveModelRules(prefs),ctx?.agent,modelKey(ctx),prefs?.preset);
  }
  // Native preferences with the session's resolved preset in place of the global one.
  function presetPreferences(s:State):NativePreferences {
    const prefs=s.nativeSettings?.preferences??{};
    return s.preset&&s.preset!=="inherit"?{...prefs,preset:s.preset as NativePreferences["preset"]}:prefs;
  }
  const refreshStatus = (ctx:AgentContext|undefined,s:State) => { if(isMainAgent(ctx)) updateStatus(ctx,s,modelKey(ctx)); };
  const refreshPulse = async (ctx:AgentContext|undefined,s:State) => { if(isMainAgent(ctx)) await updateUiPulse(ctx,s,()=>footer(ctx,s)); };
  const resetUI = (ctx:AgentContext|undefined,s?:State) => { if(isMainAgent(ctx)) clearUI(ctx,s); else if(s){s.uiStatusKnown=false;s.lastUiPulse=undefined;} };
  const telemetryMode = (s: State): "ui" | "auto" | "adaptive" | "manual" | "meter" => s.meter ? "meter" : s.uiPrefs?.uiTelemetry ? "ui" : s.autoTelemetry ? "auto" : s.uiPrefs?.adaptiveTelemetry ? "adaptive" : "manual";
  // Per-session runtime for the Freehand transcript file and meter. Not persisted:
  // adopted edits live in the branch journal; this only tracks the last written file.
  type FileRuntime = {path?:string; pathKind?:"native"|"temp"; localUrl?:string|null; lastDoc?:TranscriptDoc; written?:unknown[]; status?:string|null; raw?:unknown[]; writtenStat?:{size:number;mtimeMs:number}; adoptedStat?:{size:number;mtimeMs:number}; meterCache?:{turn:number;text:string|null}; lastMeterTurnIndex?:number; lastMeterObservedTurn?:number; meterRun?:number; lastMeterRun?:number; pendingMeter?:boolean; activeTurn?:number; descriptive?:DescriptiveReport; buildCache?:TranscriptBuildCache; pendingReverts?:TranscriptJournalEntry[][]; deferred?:boolean; lastRequestModel?:string|null; lastRequestAt?:number};
  const runtimes = new WeakMap<State, FileRuntime>();
  const rt = (s: State): FileRuntime => { let r=runtimes.get(s); if(!r){r={};runtimes.set(s,r);} return r; };
  // Same cadence for tool-result meters and the post-final-reply delivery.
  const meterDue=(s:State,r:FileRuntime,turn:number):boolean=>{
    const interval=Math.max(1,s.uiPrefs?.telemetryInterval??1);
    return r.lastMeterTurnIndex===undefined||r.lastMeterRun!==r.meterRun||turn-r.lastMeterTurnIndex>=interval||turn<r.lastMeterTurnIndex;
  };
  // A reply that calls no tool produces no tool_result, so its meter is held
  // for the next prompt instead of being appended after the turn.
  const hasToolCalls=(message:unknown):boolean=>{
    if(!message||typeof message!=="object"||!("content" in message))return false;
    const content=message.content;
    return Array.isArray(content)&&content.some((part:any)=>part?.type==="toolCall"||part?.type==="tool_use"||part?.type==="functionCall");
  };
  function applyMode(s: State, mode: ResolvedModeSettings) {
    s.cues=mode.cues;s.meter=mode.meter;s.contextAccess=mode.contextAccess;s.transcriptScope=mode.transcriptScope;
    s.compactionMode=mode.compactionMode;s.compactionReserve=mode.compactionReserve;s.promptProjectContext=mode.promptProjectContext;s.reminders=mode.reminders;
    s.ttsr=mode.ttsr;s.intentTracing=mode.intentTracing;s.bashOutput=mode.bashOutput;s.autoPrune=mode.autoPrune;s.meterStyle=mode.meterStyle;s.editTiming=mode.editTiming;
  }
  // Build the descriptive template before any native override write. Its model
  // pattern is the full `provider/id` OMP matches against (formatModelString),
  // lowercased and therefore the longest possible substring: one model only.
  async function preparePromptTemplate(s: State, ctx: NativeContext, profile: Profile): Promise<{template:PromptTemplateBinding|null;reason?:string}> {
    if(profile==="off")return {template:null,reason:"profile off"};
    if(s.promptMode!=="descriptive")return {template:null,reason:`promptMode=${s.promptMode}`};
    const pattern=modelKey(ctx)?.toLowerCase();
    if(!pattern)return {template:null,reason:"model identity unavailable"};
    let location;
    try {
      const sessionId=ctx.sessionManager?.getSessionId?.() ?? ctx.localProtocolOptions?.getSessionId?.() ?? "session";
      location=await native.resolveTranscript(ctx,sessionId);
    } catch(e) {return {template:null,reason:`transcript location unavailable: ${String(e)}`};}
    const dir=location.root??(isAbsolute(location.path)?dirname(location.path):null);
    if(!dir||!isAbsolute(dir))return {template:null,reason:"transcript location is not absolute"};
    const path=join(dir,location.root?sessionFileName(ctx,DESCRIPTIVE_TEMPLATE_FILENAME):DESCRIPTIVE_TEMPLATE_FILENAME);
    try {
      writeDescriptiveTemplate(path,{
        transcriptPath:s.contextAccess==="tool"?null:location.address,
        contextAccess:s.contextAccess??"tool",
        meter:!!s.meter,
        projectContext:s.promptProjectContext!==false,
        skills:s.skillMode,
        transcriptScope:s.transcriptScope,
      });
    } catch(e) {return {template:null,reason:`template write failed: ${String(e)}`};}
    return {template:{pattern,path}};
  }
  function promptRouting(s: State): string {
    if(s.promptTemplate)return `native template (${s.promptTemplate.pattern})`;
    return `per-turn replacement${s.promptTemplateReason?` (${s.promptTemplateReason})`:""}`;
  }
  // Reconcile the plugin's session-only native overrides with the current
  // state. Failures are recorded for status/doctor and never thrown into a hook.
  async function syncNative(s: State, ctx: NativeContext, profile = s.profile) {
    const prepared=await preparePromptTemplate(s,ctx,profile);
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
      if(prepared.template&&report.available&&report.applied.includes("systemPromptTemplates")){
        s.promptTemplate=prepared.template;
        s.promptTemplateReason=undefined;
      }else{
        s.promptTemplate=null;
        s.promptTemplateReason=prepared.template
          ? report.reason??(report.available?"systemPromptTemplates override was not applied":"native settings unavailable")
          : prepared.reason;
      }
    } catch (e) {
      s.nativeStatus = { available: false, reason: String(e), applied: [], cleared: [] };
      s.promptTemplate=null;
      s.promptTemplateReason=prepared.template?`native sync failed: ${String(e)}`:prepared.reason;
    }
  }
  async function clearNative(s: State, ctx: NativeContext) {
    try { await native.clear(ctx); } catch { /* session-scoped overrides die with the session */ }
    s.nativeStatus = undefined;
    s.promptTemplate=null;
    s.promptTemplateReason="session-only native overrides cleared";
  }
  async function contextPressure(ctx: { getContextUsage?: () => unknown } | null | undefined): Promise<number | null> {
    try {
      if (typeof ctx?.getContextUsage !== "function") return null;
      const usage = await ctx.getContextUsage();
      if (!usage || typeof usage !== "object") return null;
      const { percent: reported, tokens: rawTokens, contextWindow: rawWindow } = usage as { percent?: unknown; tokens?: unknown; contextWindow?: unknown };
      if (typeof reported === "number" && Number.isFinite(reported)) return reported;
      if (typeof rawTokens !== "number" || typeof rawWindow !== "number" || !Number.isFinite(rawTokens) || !Number.isFinite(rawWindow) || rawWindow <= 0) return null;
      const computed = 100 * rawTokens / rawWindow;
      return Number.isFinite(computed) ? computed : null;
    } catch { return null; }
  }
  const reply = (text: string) => ({content: [{type: "text" as const, text}], details: {}});

  // Only request-shape rejections justify undoing the adoption that preceded
  // the request. Rate limits, 5xx, network failures and aborts do not.
  function rejectionReason(errorMessage: string): string | null {
    const text = errorMessage;
    const status = text.match(/\b(?:http|statusCode|status(?:\s+code)?|response(?:\s+status)?|code|error)\b[^0-9\n]{0,24}\b(400|413|415|422)\b/i)?.[1]
      ?? text.match(/\b(400|413|415|422)\s*(?:bad request|payload too large|request entity too large|unsupported media type|unprocessable(?: entity)?)\b/i)?.[1]
      ?? text.match(/(?:^|\n)\s*(400|413|415|422)\b/)?.[1];
    if (status) return `HTTP ${status}`;
    const named = text.match(/\b(bad request|payload too large|request entity too large|unsupported media type|unprocessable entity)\b/i)?.[1];
    if (named) {
      const code = /bad request/i.test(named) ? 400 : /payload too large|request entity too large/i.test(named) ? 413 : /unsupported media type/i.test(named) ? 415 : 422;
      return `HTTP ${code}`;
    }
    if (/\binvalid[_\s-]?(?:api[_\s-]?)?request\b/i.test(text) || /\brequest (?:is |was )?invalid\b/i.test(text)) return "invalid request";
    if (/\btool[_ ]?(?:use|result|calls?|messages?)\b[^.\n]{0,200}\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|correspond|must|expect|preced)/i.test(text) ||
      /\b(?:pair|paired|pairing|match|mismatch|missing|without|unmatched|orphan|preced)[^.\n]{0,200}\btool[_ ]?(?:use|result|calls?|messages?)\b/i.test(text) ||
      /\brole\s*['"]?tool['"]?[^.\n]{0,200}\btool[_ ]?calls?\b/i.test(text)) return "tool_use/tool_result pairing";
    if (/\bvalidation\b[^.\n]{0,40}\b(?:error|failed|failure|exception)\b/i.test(text) ||
      /\b(?:error|failed|failure)\b[^.\n]{0,40}\bvalidation\b/i.test(text) ||
      /\b(?:failed|unable)\s+to\s+validate\b/i.test(text)) return "validation";
    return null;
  }

  async function apply(s: State, profile: Profile, requestedCustom?:string[]) {
    // Keep the full pre-filter native selection across all restricted profiles.
    // Never discover/activate tools that were absent from this baseline.
    const original = isRestricted(s.profile) ? s.original.slice() : pi.getActiveTools().filter(t=>t!==TOOL);
    const custom=requestedCustom===undefined?s.customTools:validateCustomTools(requestedCustom);
    let native=original;
    if(profile==="hybrid") native=original.filter(t=>KEEP.has(t)||(s.memoryMode==="native"&&MEMORY_TOOLS.has(t)));
    if(profile==="bash") native=original.filter(t=>t==="bash"||t==="wait"||t==="yield");
    if((profile==="hybrid"||profile==="bash")&&!native.includes("bash")) throw new Error("Bash is unavailable; refusing restricted Bash-based mode.");
    if(profile==="custom") {
      if(!custom?.length) throw new Error("No custom toolset. Use /freehand tools custom <comma-separated exact tool names>.");
      const missing=custom.filter(t=>!original.includes(t));
      if(missing.length) throw new Error(`Tools not in the native baseline: ${missing.join(", ")}. Selection unchanged.`);
      native=original.filter(t=>custom.includes(t)||t==="wait"||t==="yield");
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
  function registeredNames():Set<string> {
    const rows=pi.getAllTools();
    if(!Array.isArray(rows))throw new Error("Native tool registry unavailable");
    return new Set(rows.filter(t=>typeof t?.name==="string").map(t=>t.name));
  }
  function dynamicStatus(s:State,ctx:any) {
    const active=pi.getActiveTools(), g=s.dynamicGrant;
    let registered:Set<string>|undefined;
    try {registered=registeredNames();} catch { /* fail closed */ }
    const enabled=!!g&&!g.revoked&&g.model===modelKey(ctx)&&isRestricted(s.profile)&&!!registered;
    return {enabled,model:modelKey(ctx),profile:s.profile,authorized:enabled?g!.names:[],cleanupPending:!!g?.revoked,
      available:enabled?g!.names.filter(t=>registered!.has(t)&&s.original.includes(t)&&!active.includes(t)):[],
      added: g?[...g.added].filter(t=>active.includes(t)):[],
      registryAvailable:!!registered,
      note:"Optional native selection; exact user grant, loaded session/model only. No tool invocation, global settings, approval changes, or automatic polling. Names are OMP enabled-tool names, not guaranteed direct provider schemas."};
  }
  // Read-only discovery of the documented prerequisites for native notes-backed
  // rollover. The native host owns effective settings, safety and scheduling.
  function nativeContextStatus(s:State,ctx:any) {
    const required=["context_notes","new_context","read","grep"];
    let active:string[];
    try {const tools=pi.getActiveTools();if(!Array.isArray(tools))throw new Error("selection unavailable");active=tools;} catch {
      return {status:"selection-unknown",required,selected:null,missing:null,authorizedInactive:null,note:"Native context settings and availability are unknown. No compaction or settings change performed."};
    }
    const selected=required.filter(t=>active.includes(t)), missing=required.filter(t=>!active.includes(t));
    let authorizedInactive:string[]|null=null;
    try {const d=dynamicStatus(s,ctx);if(d.registryAvailable)authorizedInactive=missing.filter(t=>d.available.includes(t));} catch { /* no authorization inferred */ }
    return {status:missing.length?"prerequisites-not-selected":"prerequisites-selected",required,selected,missing,authorizedInactive,
      effectivePolicy:"not-inspected",note:"OMP v19.4.9 requires all four effective tools and native Notes-backed context windows setting for rollover. Selection is not proof of effective exposure or settings. If available and appropriate, use native context_notes then new_context directly; native read/grep can recover history://current/full. No need to compact routinely. Ask the user to use native settings if capability is absent; only existing exact dynamic grants can enable hidden tools. No settings writes, compaction, veto, or retry performed by Freehand."};
  }
  async function revokeDynamic(s:State) {
    const g=s.dynamicGrant;
    if(!g)return;
    if(s.dynamicBusy)throw new Error("Tool selection is busy");
    g.revoked=true; // Deny further model changes even if native cleanup fails.
    s.dynamicBusy=true;
    try {
      const before=pi.getActiveTools();
      const desired=before.filter(t=>!g.added.has(t));
      if(desired.length!==before.length)await pi.setActiveTools(desired);
      const after=pi.getActiveTools();
      if(after.some(t=>g.added.has(t)))throw new Error("Host retained a dynamically added tool; check native selection");
      s.dynamicGrant=undefined;
    } finally {s.dynamicBusy=false;}
  }
  async function activateDynamic(s:State,ctx:any,params:any,signal?:AbortSignal) {
    if(signal?.aborted)return {changed:false,reason:"Cancelled"};
    if(params.id===undefined&&params.ids===undefined)return dynamicStatus(s,ctx);
    if(s.dynamicBusy)return {changed:false,reason:"Tool selection is busy"};
    const state=dynamicStatus(s,ctx);
    if(!state.enabled)return {changed:false,reason:"Dynamic tool grant is off or unavailable. User may grant exact names via /freehand dynamic allow <names>.",...state};
    const g=s.dynamicGrant!;
    const names=validateCustomTools(params.ids===undefined?[params.id]:params.ids);
    if(params.id!==undefined&&params.ids!==undefined)throw new Error("Use id or ids, not both");
    const available=registeredNames();
    const missing=names.filter(t=>!g.names.includes(t)||!s.original.includes(t)||!available.has(t));
    if(missing.length)return {changed:false,reason:"Not in the current exact user grant and native registry",rejected:missing,...state};
    const before=pi.getActiveTools();
    const additions=names.filter(t=>!before.includes(t));
    if(!additions.length)return {changed:false,reason:"Already enabled",...state};
    if(!before.includes(TOOL))return {changed:false,reason:"Freehand is no longer in the native active selection"};
    if(signal?.aborted)return {changed:false,reason:"Cancelled"};
    s.dynamicBusy=true;
    try {
      let failed=false;
      try {await pi.setActiveTools([...before,...additions]);} catch {failed=true;}
      const after=pi.getActiveTools();
      // Record actual additions even if host throws after partial application.
      for(const t of additions)if(after.includes(t))g.added.add(t);
      const effective=additions.filter(t=>after.includes(t));
      const lost=before.filter(t=>!after.includes(t));
      return {changed:effective.length>0,requested:names,enabledNow:effective,missing:additions.filter(t=>!after.includes(t)),lostPrevious:lost,
        status:failed||lost.length||effective.length!==additions.length?"host-partial-or-rejected":"native-selection-updated",
        ...dynamicStatus(s,ctx),next:"Use native tool inventory/commands if exposed by the host on subsequent requests. No direct execution by Freehand."};
    } finally {s.dynamicBusy=false;}
  }
  function toolStatus(s:State) {
    return {profile:s.profile,baseline:s.original,active:pi.getActiveTools(),customTools:s.customTools??null,
      scope:"Direct tool exposure for the active agent only. Bash mode keeps Bash, wait, yield and freehand_context; custom mode keeps its exact native tools plus wait, yield and freehand_context. Native mounted commands, host-injected tools and permissions are unchanged. Memory mode adds tools only in hybrid; explicitly include memory tools in custom."};
  }

  function memoryStatus(s: State) {
    return {mode:s.memoryMode, profile:s.profile,
      baseline:s.original.filter(t=>MEMORY_TOOLS.has(t)),
      active:pi.getActiveTools().filter(t=>MEMORY_TOOLS.has(t)),
      scope:"Active-agent top-level tool selection only; applies to hybrid. Native mounted commands are separate; direct memory tools must be included in custom mode. No backend, retention, scoping or permission settings are changed."};
  }

  function effortStatus(s:State,ctx:any) {
    const model=modelKey(ctx);
    if(s.effortGrant && s.effortGrant.modelKey!==model) s.effortGrant=undefined;
    const current=pi.getThinkingLevel()??null;
    const advertised=effortChoices(ctx);
    const ceiling=s.effortGrant?.ceiling??null;
    const allowed=ceiling===null?[]:advertised.filter(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(ceiling));
    return {model,current,enabled:!!s.effortGrant&&s.profile!=="off",ceiling,advertised,allowed,
      scope:"Effective session effort reported by OMP, not a provider wire measurement. Manual changes remain available. No automatic effort changes or global default writes."};
  }

  function register(mode:"essential"|"discoverable") {
    if (registered) return;
    // Detect a previously loaded Freehand when OMP exposes its native inventory.
    if(typeof pi.getAllTools==="function"&&pi.getAllTools().some(t=>t?.name===TOOL))throw new Error("Duplicate Freehand tool detected. Load either the plugin or standalone extension, not both.");
    registeredLoadMode=mode;
    pi.registerTool({
      name: TOOL, label: "Freehand Context", loadMode: registeredLoadMode,
      description: "Optional Freehand controls; no housekeeping is mandatory. Use freehand_context(action=\"inspect\") after a [FH pulse] when candidates are unclear, freehand_context(action=\"drop\", ids=[\"<exact id>\"]) only for strict stale IDs, freehand_context(action=\"shorten\", id=\"<exact id>\", summary=\"<faithful summary>\") for useful evidence, and freehand_context(action=\"recall\", id=\"<exact id>\") before re-running a tool. history/groups locate old results; output/archive/cache recover records; restore/reset reverse edits. pulse/meter report resources; skills/models/effort/tools expose capabilities. help (query=topic or action) has details, including batch edits. Edits may affect cache; unknown usage is not zero. Preserve user/project constraints; delegate when useful.",
      parameters: z.object({
        action: z.enum(["inspect", "assistant_inspect", "archive", "cache", "output", "meter", "breakdown", "shorten", "drop", "recall", "restore", "reset", "skills", "prompt", "transcript_export", "transcript_apply", "transcript_discard", "effort", "models", "tools", "help", "pulse", "history", "groups"]),
        id: z.string().optional(), ids: z.array(z.string()).optional(), summary: z.string().optional(), offset: z.number().optional(), query:z.string().optional(), level:z.string().optional(),
      }),
      async execute(_id, params, signal, _update, ctx) {
        const s = get(ctx);
        if (!s || s.profile === "off") return reply("Freehand is disabled for this agent.");
        s.perf ??= { promptHits: 0, promptMisses: 0, promptBypasses: 0, contextScans: 0, contextMessages: 0, branchEntries: 0 };
        (s.perf.actions ??= {})[params.action] = (s.perf.actions[params.action] ?? 0) + 1;
        s.perf.lastAction = params.action;
        s.perf.lastActionTurn = s.observedTurns;
        if (params.action === "help") return reply(JSON.stringify(operationHelp(params.query),null,2));
        if (params.action === "pulse") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(await footer(ctx,s));
        }
        if (params.action === "tools") {
          try {return reply(JSON.stringify(await activateDynamic(s,ctx,params,signal),null,2));}
          catch(e) {return reply(JSON.stringify({changed:false,status:"unavailable-or-rejected",reason:String(e)},null,2));}
        }
        if (params.action === "models") {
          if(signal?.aborted) return reply("Cancelled.");
          try{return reply(JSON.stringify(modelDiscovery(ctx,params.query,params.offset),null,2));}
          catch{return reply(JSON.stringify({status:"unavailable",reason:"Host catalog query failed; native OMP selection remains available"}));}
        }
        if (params.action === "effort") {
          if(signal?.aborted) return reply("Cancelled.");
          try {
            const before=effortStatus(s,ctx);
            const requested=(params.level??"").trim().toLowerCase();
            if(!requested) return reply(JSON.stringify(before,null,2));
            if(!before.enabled) return reply("Effort control is off. Only the user can enable it with /freehand effort <ceiling>.");
            if(!isEffort(requested)||!before.allowed.includes(requested)) return reply(JSON.stringify({changed:false,reason:"Level is not supported or exceeds the user ceiling",...before},null,2));
            if(!isEffort(before.current)) return reply(JSON.stringify({changed:false,reason:"Current concrete effort unavailable; leave OMP in control",...before},null,2));
            if(requested===before.current) return reply(JSON.stringify({changed:false,reason:"Already at requested level",...before},null,2));
            // The v19.4.9 host uses session.setThinkingLevel(level), persist=false by default.
            pi.setThinkingLevel(requested);
            const after=effortStatus(s,ctx);
            if(after.current!==requested) {
              // Never claim a requested setting was applied when the host clamps/declines it.
              // If an unexpected value was selected, restore the previous concrete level.
              if(after.current!==before.current && after.model===before.model) pi.setThinkingLevel(before.current);
              return reply(JSON.stringify({changed:false,reason:"Host did not realize requested effort; attempted to restore previous concrete level if needed",requested,previous:before.current,...effortStatus(s,ctx)},null,2));
            }
            return reply(JSON.stringify({changed:true,previous:before.current,requested,...after,note:"For subsequent requests; no extra inference triggered by the extension."},null,2));
          } catch(e) {return reply(`Effort operation failed: ${String(e)}. Check current level with the native OMP selector.`);}
        }
        const offset = Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset!)) : 0;
        if (params.action === "prompt") return reply(JSON.stringify(s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2));
        if (params.action === "skills") {
          const query=(params.query??"").trim().toLowerCase();
          const words=query.split(/\s+/).filter(Boolean);
          const rows=s.catalog.map(row=>({row,score:words.reduce((n,w)=>n+(row.name.toLowerCase().includes(w)?3:row.description.toLowerCase().includes(w)?1:0),0)})).filter(r=>!words.length||r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.row);
          return reply(JSON.stringify({mode:s.skillMode,status:s.promptReport?.status??"not-prepared",query,total:rows.length,offset,results:rows.slice(offset,offset+12),note:"Only verified catalog entries from the main prompt. Skill descriptions are metadata; read the actual skill through the native read tool before use."},null,2));
        }
        if (params.action === "breakdown") return reply(JSON.stringify(await breakdown(ctx), null, 2));

        const branch = ctx.sessionManager.getBranch();
        const savedEdits = readEdits(branch);
        const edits = s.editsPaused ? new Map<string,string>() : new Map([...savedEdits].filter(([id])=>!s.ambiguousIds?.has(id)));
        if(params.action==="history")return reply(JSON.stringify(historySearch(branch,params.query,offset,signal),null,2));
        if(params.action==="groups")return reply(JSON.stringify(contextGroups(s,branch,edits,params.query,params.id,offset,signal),null,2));
        if(params.action==="assistant_inspect") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(assistantInspect(s,ctx,savedEdits,offset),null,2));
        }
        if(params.action==="output") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(outputDiscovery(s,branch,params.id,params.ids,signal),null,2));
        }
        if(params.action==="archive"||params.action==="cache") {
          if(signal?.aborted)return reply("Cancelled.");
          return reply(JSON.stringify(params.action==="archive"?archivedResults(s,branch,params.query,offset,signal):cacheAwareness(s,branch,ctx,edits,params.id,params.ids),null,2));
        }
        if (params.action.startsWith("transcript_")) {
          if(s.editsPaused && params.action!=="transcript_discard") return reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
          if(signal?.aborted) return reply("Cancelled.");
          if(s.transcriptBusy) return reply("A transcript operation is already in progress.");
          s.transcriptBusy=true;
          try {
            if(params.action==="transcript_export") {
              // query and offset are scoped to other actions. Ignore them here,
              // even if the provider populates them; exact IDs remain mandatory.
              return reply(JSON.stringify(exportTranscript(s,edits,params.id,params.ids),null,2));
            }
            if(params.action==="transcript_discard") return reply(JSON.stringify(discardTranscript(s)));
            const changes=prepareTranscriptEdits(s,edits);
            if(signal?.aborted) return reply("Cancelled; no changes committed.");
            if(changes.length){await pi.appendEntry(BATCH_ENTRY,{edits:changes});const set=s.editedIds??=new Set();for(const c of changes){if(c.replacement===null)set.delete(c.id);else set.add(c.id);}}
            // Cleanup failure must not misreport an already committed batch as failed.
            let cleanup:unknown;
            try { cleanup=discardTranscript(s); } catch(e) { cleanup={warning:String(e)}; }
            return reply(JSON.stringify({applied:changes.length,ids:changes.map(c=>c.id),cleanup,note:"Validated as one batch; original history preserved. Changes affect subsequent requests only."},null,2));
          } catch(e) { return reply(`Transcript operation failed: ${String(e)}`); }
          finally { s.transcriptBusy=false; }
        }
        if(s.transcriptBusy && ["shorten","drop","restore","reset"].includes(params.action)) return reply("A context edit operation is in progress; retry afterward.");
        if(s.editsPaused && ["shorten","drop"].includes(params.action)) return reply("Context edits are paused by the user. /freehand edits resume re-enables them.");
        if (params.action === "inspect" || params.action === "meter") {
          const editableIds=new Set(s.editsPaused?[]:eligible(s).map(m=>m.toolCallId));
          const rows = s.active.map(m => ({
            id: m.toolCallId, tool: m.toolName, chars: textOf(m).length,
            visibleChars: edits.get(m.toolCallId)?.length ?? textOf(m).length,
            edited: edits.has(m.toolCallId), savedEdit: savedEdits.has(m.toolCallId), editable: editableIds.has(m.toolCallId),
          })).sort((a,b) => b.visibleChars - a.visibleChars);
          return reply(JSON.stringify({
            profile: s.profile, contextEdits:{mode:s.editsPaused?"paused":"active",saved:savedEdits.size}, prompt:s.promptReport??null, context: await ctx.getContextUsage(), effort:effortStatus(s,ctx),
            usage: usageFrom(branch), resources: resourceLedger(ctx), ...(params.action === "meter" ? {treeResources:treeResources(ctx,signal,offset),nativeContext:nativeContextStatus(s,ctx)} : {}), liveUsage: liveReport(s), elapsedSinceLoadSeconds: Math.round((Date.now()-s.started)/1000),
            usageScope: "usage is assistant-only on current branch; resources is the separate native indexed session ledger; treeResources is an alternative call-record view. Never add these views. Context is OMP's estimate, not exact post-edit wire tokens.",
            estimatedTextCharsRemoved: rows.reduce((n,r) => n + r.chars-r.visibleChars,0),
            assistantEdits:{enabled:assistantAllowed(s,ctx),saved:[...savedEdits.keys()].filter(id=>ASSISTANT_ID.test(id)).length,estimatedTextCharsRemoved:assistantAllowed(s,ctx)&&!s.editsPaused&&s.assistantReplay?.status!=="size-guard-bypassed"?(s.assistantRows??[]).reduce((n,r)=>n+Math.max(0,r.text.length-(edits.get(r.id)?.length??r.text.length)),0):0},
            ...(params.action === "inspect" ? {reclaimable: reclaimableSummary(s, edits), total: rows.length, offset, pageSize:25, returned:rows.slice(offset,offset+25).length, nextOffset:offset+25<rows.length?offset+25:null, results: rows.slice(offset,offset+25)} : {}),
          },null,2));
        }
        if (signal?.aborted) return reply("Cancelled.");
        if (params.action === "reset" || params.action === "restore") {
          // Reset and multi-restore are one journal transaction. They remain available
          // when the overlay is paused, and never restore compacted-away messages.
          let ids:string[];
          if(params.action==="reset") ids=[...savedEdits.keys()];
          else {
            const one=typeof params.id==="string"&&params.id.trim()?params.id:undefined;
            const many=Array.isArray(params.ids)&&params.ids.length?params.ids:undefined;
            if((one&&many)||(!one&&!many)|| (many&&(many.length>25||many.some(x=>typeof x!=="string"||!x.trim())||new Set(many).size!==many.length))) return reply("Supply id or 1–25 distinct exact IDs, not both.");
            ids=one?[one]:many!;
            if(ids.some(id=>!savedEdits.has(id))) return reply("No edit for one or more selected IDs; nothing restored.");
          }
          if(!ids.length) return reply("No saved edits on current branch.");
          s.transcriptBusy=true;
          try {
            if(s.transcript)discardTranscript(s);
            await pi.appendEntry(BATCH_ENTRY,{edits:ids.map(id=>({id,replacement:null} satisfies Edit))});
            for(const id of ids)s.editedIds?.delete(id);
            return reply(`Cleared ${ids.length} edits on current branch. Originals are visible if still in active context; compacted-away messages are not reinserted.`);
          } finally {s.transcriptBusy=false;}
        }
        if (params.action === "drop" && Array.isArray(params.ids) && params.ids.length) {
          if (params.id !== undefined) return reply("Supply id or ids, not both.");
          const ids = params.ids;
          if (ids.length > 25 || ids.some(x => typeof x !== "string" || !x.trim()) || new Set(ids).size !== ids.length) return reply("Supply 1–25 distinct exact IDs, not both.");
          if (ids.some(id => ASSISTANT_ID.test(id))) return reply("Assistant messages do not support drop; use shorten, recall or restore.");
          const active = new Map(s.active.map(m => [m.toolCallId, m]));
          for (const id of ids) {
            const current = active.get(id);
            const originals = branch.filter(e => e.type === "message" && isResult(e.message) && e.message.toolCallId === id);
            if (!current || !eligible(s).includes(current) || originals.length > 1) return reply(`Choose an active text-only tool result with an unambiguous ID: ${id}`);
            if (markerFor(id).length >= (edits.get(id)?.length ?? textOf(current).length)) return reply(`Replacement would not reduce visible text: ${id}`);
          }
          s.transcriptBusy = true;
          try {
            if (s.transcript) discardTranscript(s);
            await pi.appendEntry(BATCH_ENTRY, { edits: ids.map(id => ({ id, replacement: markerFor(id) } satisfies Edit)) });
            const set = s.editedIds ??= new Set();
            for (const id of ids) set.add(id);
            return reply(`Dropped ${ids.length} tool results in one reversible batch: ${ids.join(", ")}.`);
          } finally { s.transcriptBusy = false; }
        }
        const id = params.id;
        if (!id) return reply("Provide a tool result ID from inspect.");
        if(ASSISTANT_ID.test(id)) {
          const originals=recordedAssistants(branch);
          const row=[...originals.values()].find(r=>r.id===id);
          if(!row)return reply("Assistant ID is missing, ambiguous, or no longer matches the recorded unsigned text.");
          if(params.action==="recall") {
            if(typeof params.query==="string"&&params.query.trim())return reply(JSON.stringify({...searchRecordedText(row.text,params.query,offset),scope:"Recorded unsigned assistant text only; offset counts matching lines."},null,2));
            const start=Math.min(offset,row.text.length),end=Math.min(start+12000,row.text.length);
            return reply(`Original assistant text: chars [${start}, ${end}) of ${row.text.length}; returned=${end-start}; nextOffset=${end<row.text.length?end:"none"}.\n${row.text.slice(start,end)}`);
          }
          if(params.action!=="shorten")return reply("Assistant messages support shorten, recall and restore only; no drop or transcript export.");
          if(!assistantAllowed(s,ctx))return reply("Assistant editing is off or unsupported for this model. User may enable /freehand assistant on for the active model/API.");
          const current=s.assistantRows?.find(r=>r.id===id&&r.fingerprint===row.fingerprint);
          if(!current)return reply("Choose an active eligible historical assistant message from assistant_inspect.");
          if(params.ids?.length)return reply("Assistant shorten requires one exact id.");
          const summary=params.summary?.trim()??"";
          if(!summary)return reply("Provide a nonempty faithful summary.");
          const replacement=`${markerFor(id)}\n${summary}`;
          if(replacement.length>=(edits.get(id)?.length??row.text.length))return reply("Replacement would not reduce visible text.");
          s.transcriptBusy=true;
          try{
            if(s.transcript)discardTranscript(s);
            await pi.appendEntry(ENTRY,{id,replacement} satisfies Edit);
            return reply("Saved assistant text overlay for subsequent requests; original branch history unchanged. Provider replay compatibility is experimental; inspect assistant_inspect after the next request for guard/recovery status. Native context_notes/new_context is an alternative if available.");
          }finally{s.transcriptBusy=false;}
        }
        const current = s.active.find(m => m.toolCallId === id);
        const originals = branch.flatMap(e => e.type === "message" && isResult(e.message) && e.message.toolCallId===id ? [e.message] : []);
        const original=originals[0];
        if (params.action === "recall") {
          if(originals.length>1||s.active.filter(m=>m.toolCallId===id).length>1)return reply("Ambiguous result ID; recall refused.");
          const m = original ?? current;
          if (!m) return reply("Result not found on current branch.");
          const full = textOf(m);
          if(typeof params.query === "string" && params.query.trim()) {
            if(!textOnly(m)) return reply("Search recall requires a recorded text-only result. Omit query for ordinary recall.");
            return reply(JSON.stringify(searchRecordedText(full,params.query,offset),null,2));
          }
          const start=Math.min(offset,full.length), end=Math.min(start+12000,full.length);
          return reply(`Original text: chars [${start}, ${end}) of ${full.length}; returned=${end-start}; nextOffset=${end<full.length?end:"none"}; non-text blocks not returned.\n${full.slice(start,end)}`);
        }
        if (!current || !eligible(s).includes(current) || originals.length>1) return reply("Choose an active text-only tool result with an unambiguous ID.");
        const marker = markerFor(id);
        const summary = params.summary?.trim() ?? "";
        if (params.action === "shorten" && !summary) return reply("Provide a nonempty summary.");
        const replacement = params.action === "drop" ? marker : `${marker}\n${summary}`;
        if (replacement.length >= (edits.get(id)?.length ?? textOf(current).length)) return reply("Replacement would not reduce visible text.");
        s.transcriptBusy=true;
        try {
          if(s.transcript)discardTranscript(s);
          await pi.appendEntry(ENTRY,{id,replacement} satisfies Edit);
          (s.editedIds ??= new Set()).add(id);
          return reply("Saved for subsequent requests; raw history and tool pairing preserved.");
        } finally {s.transcriptBusy=false;}
      },
    });
    registered = true;
  }

  function scopedRows(saved:SavedProfile):SavedProfile[] {
    const {modelProfiles,...primary}=saved;
    return [primary,...(modelProfiles??[])];
  }
  // The live session configuration as a saved profile (profile save / model binding).
  function sessionSnapshot(s:State,onlyModel:string|null):SavedProfile {
    return {version:1,profile:s.profile,memoryMode:s.memoryMode,promptMode:s.promptMode,skillMode:s.skillMode,autoTelemetry:s.autoTelemetry,effortGrant:s.profile!=="off"?s.effortGrant??null:null,...(onlyModel?{onlyModel}:{}),...(s.customTools?{customTools:s.customTools}:{}),
      ...(s.cues?{cues:s.cues}:{}),...(typeof s.meter==="boolean"?{meter:s.meter}:{}),...(s.meterStyle?{meterStyle:s.meterStyle}:{}),...(s.editTiming?{editTiming:s.editTiming}:{}),...(s.contextAccess?{contextAccess:s.contextAccess}:{}),...(s.transcriptScope?{transcriptScope:s.transcriptScope}:{}),
      ...(s.compactionMode?{compactionMode:s.compactionMode}:{}),...(typeof s.compactionReserve==="number"?{compactionReserve:s.compactionReserve}:{}),...(typeof s.promptProjectContext==="boolean"?{promptProjectContext:s.promptProjectContext}:{}),...(s.reminders?{reminders:s.reminders}:{}),...(s.ttsr?{ttsr:s.ttsr}:{}),...(s.intentTracing?{intentTracing:s.intentTracing}:{}),...(s.bashOutput?{bashOutput:s.bashOutput}:{}),...(s.autoPrune?{autoPrune:s.autoPrune}:{})};
  }
  async function restoreProfile(s:State,ctx:any,saved:SavedProfile|null) {
    const legacy=saved?.onlyModel?scopedRows(saved).find(row=>row.onlyModel===modelKey(ctx)):saved;
    // A model rule or session preset names this model explicitly, so a missing
    // legacy model binding does not turn it off.
    const explicit=s.presetSource==="model"||s.presetSource==="session";
    const selected=mergePreferences<SavedProfile>(legacy,!!saved?.onlyModel&&!legacy&&!explicit,presetPreferences(s));
    // Discard a transient export before changing its owning profile. Historical edits
    // remain in the branch journal; off mode does not apply those edits.
    discardTranscript(s);
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;s.cleanupOpportunityOpen=false;s.catalog=[];s.promptReport=undefined;s.lastFooter=undefined;
    s.promptCache=undefined;
    const pref=presetPreferences(s);
    if(pref.contextEditing==="paused"||pref.contextEditing==="enabled")s.editsPaused=pref.contextEditing==="paused";
    s.uiPrefs=effectiveUi(pref);
    s.memoryMode=selected?.memoryMode??"lean";s.promptMode=selected?.promptMode??"normal";
    s.skillMode=selected?.skillMode??"full";s.autoTelemetry=selected?.autoTelemetry??false;
    if(s.uiPrefs.uiTelemetry)s.autoTelemetry=false;
    applyMode(s,resolveModeSettings(pref,selected));
    // Apply session-only native overrides before the profile's setActiveTools
    // triggers a base-prompt rebuild, so skill/compaction policy is in force.
    const targetProfile=selected?.profile??(saved?.onlyModel?"off":"context");
    await syncNative(s,ctx,targetProfile);
    // A meter defaults to every turn (FreeHand) unless an interval was set explicitly.
    if(s.meter&&typeof pref.telemetryInterval!=="number")s.uiPrefs={...s.uiPrefs,telemetryInterval:1};
    s.effortGrant=undefined;s.customTools=selected?.customTools;
    const g=selected?.effortGrant;
    if(selected?.profile!=="off" && g && g.modelKey===modelKey(ctx) && isEffort(pi.getThinkingLevel()) && effortChoices(ctx).some(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(g.ceiling))) s.effortGrant=g;
    try {await apply(s,targetProfile);}
    catch(e) {
      const fallback=saved?.onlyModel?"off":"context";
      s.memoryMode="lean";s.promptMode="normal";s.skillMode="full";s.autoTelemetry=false;s.effortGrant=undefined;s.customTools=undefined;
      notifyUI(ctx,`Saved profile could not be applied; falling back to ${saved?.onlyModel?"off":"context-only"}: ${String(e)}`,"warning");
      await syncNative(s,ctx,fallback);
      await apply(s,fallback);
    }
    s.lastModel=modelKey(ctx);
  }
  // Freehand stays out of a stock session: no state or hooks, and leaked
  // ancestor overrides restored to their baselines for this session.
  async function isolateSession(ctx:any,id:string,snapshot:SettingsSnapshot|undefined) {
    const known=isolatedSessions.has(id);
    isolatedSessions.set(id,snapshot);
    isolatedKeys.set(id,isolationKey(ctx));
    if(known)return;
    let isolation:{restored:string[];promptAffected:boolean}={restored:[],promptAffected:false};
    try { isolation=await native.isolate(ctx); } catch { /* fail closed: no state or hooks */ }
    if(isolation.promptAffected) isolatedPrompts.add(id); else isolatedPrompts.delete(id);
  }
  async function activateSession(ctx:any,id:string,s:State):Promise<boolean> {
    const agent=ctx.agent;
    states.set(id,s);
    sessionAgents.set(id,{kind:agent.kind,name:agent.kind==="sub"&&typeof agent.name==="string"?agent.name.trim().toLowerCase():undefined});
    const profileLocation=await (options.resolvePath??(()=>resolveProfilePath(options.host?.getAgentDir)))();
    s.profileLocation=profileLocation;
    try {register(loadMode(s.nativeSettings?.preferences??{}));} catch(e){states.delete(id);sessionAgents.delete(id);if(isMainAgent(ctx))notifyUI(ctx,`Freehand startup refused: ${String(e)}`,"warning");return false;}
    let saved:SavedProfile|null=null;
    try {saved=readProfile(profileLocation.path);} catch(e) {if(isMainAgent(ctx))notifyUI(ctx,`Freehand profile ignored: ${String(e)}`,"warning");}
    s.savedScope=saved?.onlyModel?saved:undefined;
    await restoreProfile(s,ctx,saved);
    return true;
  }
  function newState():State {
    const original = pi.getActiveTools().filter(t => t !== TOOL);
    return {memoryMode:"lean",promptMode:"normal",skillMode:"full",catalog:[],profile:"off", original, active:[], started:Date.now(), samples:[], observedTurns:0, autoTelemetry:false, telemetryPrepared:0};
  }
  pi.on("session_start", async (_event,ctx) => {
    const agent = ctx?.agent;
    if (agent?.kind !== "main" && agent?.kind !== "sub") return;
    const id = ctx.sessionManager.getSessionId();
    if (states.has(id)) return;
    const s=newState();
    s.nativeSettings=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host);
    s.uiPrefs=effectiveUi(s.nativeSettings.preferences);
    const target=targetPreset(ctx,s.nativeSettings.preferences);
    if(target.preset==="stock")return isolateSession(ctx,id,s.nativeSettings);
    s.preset=target.preset;s.presetSource=target.source;
    if(isMainAgent(ctx)&&s.nativeSettings.ignored.length)notifyUI(ctx,`Freehand: invalid native preferences ignored (${s.nativeSettings.ignored.join(", ")}); /freehand doctor`,"warning");
    if(isMainAgent(ctx)&&options.nativeSettings&&s.nativeSettings.status!=="native")notifyUI(ctx,"Freehand: native plugin settings unavailable; using scoped legacy preferences. /freehand doctor", "warning");
    if(!await activateSession(ctx,id,s))return;
    refreshStatus(ctx,s);
    if(isMainAgent(ctx)&&!s.uiPrefs?.quietStartup)notifyUI(ctx,`Freehand v40: ${s.profile}; effort=${s.effortGrant?.ceiling??"off"}. /freehand`,"info");
  });
  // Re-resolve the session's preset when its model, the agent/model rules, or
  // a session preset changed. Returns true when the base prompt must be rebuilt.
  async function retarget(ctx:any,force=false,quiet=false):Promise<boolean> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(!id)return false;
    const s=get(ctx);
    if(!s){
      if(!isolatedSessions.has(id))return false;
      const snapshot=isolatedSessions.get(id);
      if(!force&&isolatedKeys.get(id)===isolationKey(ctx))return false;
      isolatedKeys.set(id,isolationKey(ctx));
      const target=targetPreset(ctx,snapshot?.preferences),preset=target.preset;
      if(preset==="stock")return false;
      // Stock → Freehand: drop the isolation records, then start as a fresh session.
      try { await native.clear(ctx); } catch { /* overrides die with the session */ }
      isolatedSessions.delete(id);isolatedPrompts.delete(id);
      const next=newState();
      next.nativeSettings=snapshot;next.uiPrefs=effectiveUi(snapshot?.preferences??{});next.preset=preset;next.presetSource=target.source;
      if(!await activateSession(ctx,id,next)){await isolateSession(ctx,id,snapshot);return false;}
      if(!quiet)notifyUI(ctx,`Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx)??"this model"}.`,"info");
      return true;
    }
    const target=targetPreset(ctx,s.nativeSettings?.preferences),preset=target.preset;
    if(!force&&preset===s.preset&&target.source===s.presetSource)return false;
    if(preset==="stock"){
      // Freehand → stock: restore the native tool selection and every override.
      try{discardTranscript(s);}catch{/* temporary transcript cleanup is best effort */}
      try{await apply(s,"off");}catch{/* keep going: overrides still clear */}
      await clearNative(s,ctx);
      resetUI(ctx,s);
      states.delete(id);sessionAgents.delete(id);runtimes.delete(s);
      await isolateSession(ctx,id,s.nativeSettings);
      if(!quiet)notifyUI(ctx,`Freehand: stock OMP (${target.source}) for ${modelKey(ctx)??"this model"}.`,"info");
      return true;
    }
    s.preset=preset;s.presetSource=target.source;
    let saved:SavedProfile|null=null;
    try {saved=readProfile(s.profileLocation?.path??null);} catch { /* keep the model scope only */ }
    s.savedScope=saved?.onlyModel?saved:undefined;
    await restoreProfile(s,ctx,saved);
    if(!quiet)notifyUI(ctx,`Freehand: preset ${preset} (${target.source}) for ${modelKey(ctx)??"this model"}: ${s.profile}.`,"info");
    return true;
  }
  // /freehand agents, models and preset bump the epoch so stock sessions re-resolve.
  let rulesEpoch=0;
  const isolatedKeys=new Map<string,string>();
  const isolationKey=(ctx:any)=>`${modelKey(ctx)??""}|${rulesEpoch}`;
  // Sessions whose next prompt must be rebuilt after a command switched presets.
  const rebuildNext=new Set<string>();
  // Force one base-prompt rebuild so the prompt matches the current overrides.
  async function rebuiltPrompt(ctx:any,current:unknown):Promise<string[]|undefined> {
    if(typeof ctx?.hideSkill!=="function"||typeof ctx?.unhideSkill!=="function"||typeof ctx?.getSystemPrompt!=="function")return undefined;
    try {
      await ctx.hideSkill("__freehand_noop__");
      await ctx.unhideSkill("__freehand_noop__");
      const rebuilt=await ctx.getSystemPrompt();
      const next=Array.isArray(rebuilt)?rebuilt:[rebuilt];
      const previous=Array.isArray(current)?current:[current];
      return next.length!==previous.length||next.some((block,index)=>block!==previous[index])?next:undefined;
    } catch { return undefined; }
  }
  function observeCleanupOpportunity(s: State, actionable: boolean) {
    if(!actionable||s.editsPaused){s.cleanupOpportunityOpen=false;return;}
    if(s.cleanupOpportunityOpen)return;
    s.cleanupOpportunityOpen=true;
    const perf=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
    perf.missedOpportunities=(perf.missedOpportunities??0)+1;
  }
  type HookCtx = { cwd?: string; agent?: { kind?: string }; model?: { provider?: string; id?: string; api?: string; cost?: { input?: number; cacheRead?: number } }; localProtocolOptions?: NativeContext["localProtocolOptions"]; sessionManager: { getSessionId?(): string | null; getBranch(): unknown[]; getHeader?(): { timestamp?: unknown } | null } };
  function clearTransient(ctx: HookCtx) { const s=get(ctx); if(s) { const prev=runtimes.get(s);runtimes.set(s,{path:prev?.path,pathKind:prev?.pathKind,localUrl:prev?.localUrl});s.interventionCounts=undefined;try{discardTranscript(s);}catch{/* temporary file may need manual cleanup */} s.active=[];s.assistantRows=undefined;s.assistantGrant=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantRecovery=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined; s.samples=[]; s.observedTurns=0; s.telemetryPrepared=0; s.lastFooter=undefined; s.coldCachePending=undefined; s.cleanupOpportunityOpen=false; s.lastAlertKey=undefined; s.catalog=[]; s.promptReport=undefined; s.promptCache=undefined; s.effortGrant=undefined; resetUI(ctx,s); refreshStatus(ctx,s);}else if(isMainAgent(ctx))clearUI(ctx); }
  for(const name of ["ttsr_triggered","todo_reminder","auto_compaction_start","auto_retry_start"] as const) {
    pi.on(name, (event:{reason?:unknown},ctx) => {
      const s=get(ctx);if(!s||s.profile==="off")return;
      const counts=s.interventionCounts??={};
      counts[name]=(counts[name]??0)+1;
      if(name==="auto_compaction_start") {
        const rec=reclaimableSummary(s);
        observeCleanupOpportunity(s,!s.editsPaused&&rec.eligibleCount>0&&rec.reclaimableChars>=2000);
      }
    });
  }
  // compaction=last-resort is enforced by session-only native overrides
  // (compaction.thresholdPercent and compaction.idleEnabled) in syncNative().
  // There is no pre-compact veto and no auto-compaction reason correlation.
  pi.on("session_clear", (_event,ctx) => clearTransient(ctx));
  pi.on("session_switch", (_event,ctx) => clearTransient(ctx));
  pi.on("session_branch", (_event,ctx) => clearTransient(ctx));
  pi.on("session_tree", (_event,ctx) => clearTransient(ctx));
  // Observe successful compaction. The only pre-compact hook is the opt-in
  // compaction=last-resort deferral above; no nested compaction from a tool.
  pi.on("session_compact", (_event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    s.active=[];s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;s.layout=undefined;s.ambiguousIds=undefined;s.editedIds=undefined;s.cleanupOpportunityOpen=false;
    s.lastFooter=undefined;
    s.coldCachePending=undefined;
    s.lastAlertKey=undefined;
    try {discardTranscript(s);} catch {notifyUI(ctx,"Freehand: temporary transcript cleanup failed; discard it before exporting again.","warning");}
    // Preserve model-specific effort, profile, catalog, usage, and branch journal.
  });
  pi.on("agent_view_changed", (event, ctx) => { const s = get(ctx); if (!s) return; if (event?.agentId) { resetUI(ctx, s); return; } refreshStatus(ctx, s); });
  pi.on("session_shutdown", async (_event,ctx) => {
    const id=ctx.sessionManager.getSessionId();
    const s=get(ctx);
    if(!s) {
      if(isolatedSessions.delete(id)) {
        isolatedPrompts.delete(id);isolatedKeys.delete(id);sessionPresets.delete(id);
        try { await native.clear(ctx); } catch { /* overrides die with the session */ }
      }
      return;
    }
    // Restore every session-only native override this session applied.
    await clearNative(s,ctx);
    try {discardTranscript(s);} catch { /* unexpected filesystem failure may leave a temporary file */ }
    const r=runtimes.get(s);
    // Only the old %TEMP%/omp-freehand fallback is plugin-owned and removable.
    // A native artifacts transcript persists across resume like other OMP artifacts.
    if(r?.path&&r.pathKind==="temp"){try{const dir=dirname(r.path);if(basename(dirname(dir))==="omp-freehand")rmSync(dir,{recursive:true,force:true});else unlinkSync(r.path);}catch{/* best effort: temp cleanup */}}
    resetUI(ctx,s);
    states.delete(id);
    sessionAgents.delete(id);
    isolatedSessions.delete(id);
    isolatedPrompts.delete(id);isolatedKeys.delete(id);sessionPresets.delete(id);
  });
  function fileStat(path:string):{size:number;mtimeMs:number}|null {
    try {const stat=lstatSync(path);return stat.isFile()&&!stat.isSymbolicLink()?{size:stat.size,mtimeMs:stat.mtimeMs}:null;} catch {return null;}
  }
  // Resolve the transcript location once per session: the native local:// root
  // when the session has an artifacts dir, else the old temp fallback.
  async function ensureTranscriptPath(s:State,ctx:HookCtx) {
    const r=rt(s);
    if(r.path)return;
    const location=await native.resolveTranscript(ctx,ctx.sessionManager.getSessionId?.()??"session");
    r.path=location.path;r.pathKind=location.location;r.localUrl=location.location==="native"?location.address:null;
  }
  // Adopt edits made to the transcript file since it was last written. Accepted
  // edits are journaled (reversible, persistent); rejections are reported only.
  async function adoptPending(s:State,ctx:HookCtx) {
    const r=rt(s);
    if(s.contextAccess==="tool"||s.editsPaused||!r.path||!r.lastDoc)return;
    const stat=fileStat(r.path);
    // The stat fast path skips read+parse+hash while the file is exactly the
    // plugin's own last write; adoptedStat makes repeated tool_result calls
    // idempotent after an external edit was already journaled.
    const sameAdopted=!!stat&&!!r.adoptedStat&&stat.size===r.adoptedStat.size&&Math.abs(stat.mtimeMs-r.adoptedStat.mtimeMs)<1;
    const sameWritten=!!stat&&!!r.writtenStat&&stat.size===r.writtenStat.size&&Math.abs(stat.mtimeMs-r.writtenStat.mtimeMs)<1;
    if(sameAdopted||sameWritten)return;
    const branch=ctx.sessionManager.getBranch();
    try {
      const res=adoptTranscript({path:r.path,lastDoc:r.lastDoc,scope:s.transcriptScope??"safe",branch,edits:readEdits(branch),writtenStat:r.writtenStat});
      if(res.status==="rejected"){r.deferred=false;r.status=`transcript edit rejected: ${res.reason??"invalid edit"}`;}
      else {
        const note=res.ignored?.length?`kept ${res.ignored.length} result(s) unchanged (edit would not be shorter)`:null;
        if(res.status==="changed"){
          // cache-aware: defer an edit whose cache break costs more than ten
          // calls to recoup. The model's file content stays untouched.
          if(s.editTiming==="cache-aware"&&res.changes){
            const decision=cacheEditDecision({doc:r.lastDoc,changes:res.changes,model:modelKey(ctx),lastModel:r.lastRequestModel??null,lastRequestAt:r.lastRequestAt,now:Date.now(),inputCost:ctx.model?.cost?.input,cacheReadCost:ctx.model?.cost?.cacheRead});
            if(!decision.apply){
              r.deferred=true;
              const calls=Number.isFinite(decision.breakEvenCalls)?Math.ceil(decision.breakEvenCalls):"∞";
              r.status=`transcript edit deferred (cache, ~${calls} calls to break even)`;
              return;
            }
          }
          r.deferred=false;
          for(const j of res.journal)await pi.appendEntry(j.entryType,j.payload);
          if(res.revert?.length)(r.pendingReverts??=[]).push(res.revert);
          r.status=`transcript edit applied${note?`; ${note}`:""}`;
        }
        else {r.deferred=false;if(note)r.status=`transcript edit: ${note}`;}
      }
      if(stat)r.adoptedStat=stat;
    } catch(e) {r.status=`transcript edit rejected: ${String(e)}`;if(stat)r.adoptedStat=stat;}
  }
  // replaced by the current state; the meter line carries the reason.
  async function writeTranscript(s:State,ctx:HookCtx,messages:unknown[]) {
    const r=rt(s);
    if(s.contextAccess==="tool")return;
    // A deferred cache-aware edit must keep the model's file content intact;
    // the next turn that passes the rule rewrites the complete document.
    if(r.deferred){r.written=messages;return;}
    await ensureTranscriptPath(s,ctx);
    if(!r.path)return;
    const branch=ctx.sessionManager.getBranch();
    const doc=buildTranscript(messages,branch,readEdits(branch),readStructural(branch),s.transcriptScope??"safe",{cache:r.buildCache});
    const current=fileStat(r.path);
    const unchangedSinceWrite=!!current&&!!r.writtenStat&&current.size===r.writtenStat.size&&Math.abs(current.mtimeMs-r.writtenStat.mtimeMs)<1;
    // Compare against the in-memory last hash; never re-read and hash the file.
    // The hash skip only applies while the file is still our own last write, so
    // a rejected external edit is rewritten back to the current state.
    writeTranscriptFile(r.path,doc,{previousHash:unchangedSinceWrite?r.lastDoc?.hash:undefined});
    r.lastDoc=doc;r.written=messages;
    r.writtenStat=fileStat(r.path)??undefined;
    r.adoptedStat=undefined;
  }

  // Track the in-flight native turn index for the meter. turn_start fires before
  // the turn's tool results; turn_end updates the fallback for hosts that omit it.
  pi.on("turn_start", (event,ctx) => {
    const s=get(ctx);
    if(!s) return;
    const r=rt(s);
    if(event.turnIndex===0){r.meterRun=(r.meterRun??0)+1;r.meterCache=undefined;}
    if(typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex))r.activeTurn=event.turnIndex;
  });
  pi.on("turn_end", async (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off") return;
    const failed=event.message as any;
    if(s.assistantApplied&&failed?.role==="assistant"&&failed.stopReason==="error"&&typeof failed.errorMessage==="string"&&
      /conversation replay|history replay|replay.{0,80}(limit|invalid|reject|fail|error)|(?:invalid|missing|mismatch|modified).{0,80}(?:signature|thinking block|reasoning block|tool.call|previous.response)|(?:signature|thinking block|reasoning block|tool.call|previous.response).{0,80}(?:invalid|missing|mismatch|modified)/i.test(failed.errorMessage)){
      s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantApplied=0;
      s.assistantRecovery="assistant-overlays-disabled-after-replay-like-error";
      notifyUI(ctx,"Freehand: replay-like provider error observed with assistant edits applied. Assistant overlays disabled for subsequent requests; saved edits retained. No automatic retry. If needed use /freehand edits pause and native context rollover.","warning");
    }
    const sample=sampleTurn(event);
    s.observedTurns++;
    s.samples.push(sample);
    if (s.samples.length>32) s.samples.shift();
    const fr=rt(s);
    const turnResults:unknown[]=Array.isArray(event.toolResults)?event.toolResults:[];
    const rejection=failed?.role==="assistant"&&failed.stopReason==="error"&&typeof failed.errorMessage==="string"?rejectionReason(failed.errorMessage):null;
    let reverted=false;
    if(rejection&&fr.pendingReverts?.length){
      const batches=fr.pendingReverts;
      fr.pendingReverts=undefined;
      try {
        // Reverse order: the last adoption is undone first, so each inverse
        // sees the state its own adoption produced.
        for(const batch of [...batches].reverse())for(const entry of batch)await pi.appendEntry(entry.entryType,entry.payload);
        fr.deferred=false;
        reverted=true;
      } catch(e) {fr.status=`transcript edit revert failed: ${String(e)}`;}
    }
    if(!reverted)fr.pendingReverts=undefined;
    if(reverted){
      const seen=fr.raw??fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message);
      try {
        await writeTranscript(s,ctx,[...seen,...turnResults.filter(m=>m&&!seen.includes(m))]);
        fr.status=`transcript edit reverted: provider rejected the request (${rejection})`;
      } catch(e) {fr.status=`transcript edit reverted; transcript write failed: ${String(e)}`;}
    }
    if(s.contextAccess&&s.contextAccess!=="tool"&&!reverted){
      // Adopt the model's edits from this turn first, then rewrite the file so it
      // reflects them plus the new turn.
      await adoptPending(s,ctx);
      const seen=fr.raw??fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message);
      try {await writeTranscript(s,ctx,[...seen,...[event.message,...turnResults].filter(m=>m&&!seen.includes(m))]);}
      catch(e) {fr.status=`transcript write failed: ${String(e)}`;}
    }
    if(typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex))fr.activeTurn=event.turnIndex;
    if(s.meter&&event.message?.role==="assistant"&&turnResults.length===0&&!hasToolCalls(event.message)){
      const turn=typeof event.turnIndex==="number"&&Number.isFinite(event.turnIndex)?event.turnIndex:fr.activeTurn??Math.max(0,s.observedTurns-1);
      fr.pendingMeter=fr.lastMeterObservedTurn!==s.observedTurns&&meterDue(s,fr,turn);
    }
    s.perf ??= { promptHits: 0, promptMisses: 0, promptBypasses: 0, contextScans: 0, contextMessages: 0, branchEntries: 0 };
    const rec = reclaimableSummary(s);
    s.perf.peakReclaimableChars = Math.max(s.perf.peakReclaimableChars ?? 0, rec.reclaimableChars);
    const pressure = await contextPressure(ctx);
    if (pressure !== null) s.perf.peakContextPercent = Math.max(s.perf.peakContextPercent ?? 0, Number(pressure.toFixed(1)));
    observeCleanupOpportunity(s, shouldAlertPulse(s, pressure, rec, !!s.coldCachePending).triggered);
    refreshStatus(ctx,s);
    await refreshPulse(ctx,s);
  });
  // The tool-result hook runs before the next provider request. It returns passive
  // context, not a queued message. Report the previous completed turn explicitly.
  // Equal text within a batch is deduplicated by the host. No raw output is injected.
  pi.on("tool_result", async (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off" || event.toolName === TOOL || event.parentToolCallId) return;
    // A tool result proves the request that followed the adoption was
    // accepted, so a later failure must not revert that adoption.
    rt(s).pendingReverts=undefined;
    // telemetry=meter: one neutral line per interval, delivered as passive
    // context and memoized so every tool_result of a turn returns the same
    // string; the host deduplicates identical values to one developer message.
    if (s.meter) {
      const r=rt(s);
      const turn=typeof r.activeTurn==="number"&&Number.isFinite(r.activeTurn)?r.activeTurn:s.observedTurns;
      if(r.meterCache&&r.meterCache.turn===turn)return r.meterCache.text?{additionalContext:r.meterCache.text}:undefined;
      if(!meterDue(s,r,turn)){r.meterCache={turn,text:null};return;}
      // Adopt transcript edits made earlier in this turn before reporting status.
      await adoptPending(s,ctx);
      // Shown turn is cumulative and 1-based like FreeHand; host turnIndex restarts every run.
      const text=await meterLine(ctx,s,{turn:s.observedTurns+1,transcriptStatus:r.status});
      r.status=null;r.meterCache={turn,text};r.lastMeterTurnIndex=turn;r.lastMeterObservedTurn=s.observedTurns+1;r.lastMeterRun=r.meterRun;s.telemetryPrepared++;
      return {additionalContext:text};
    }
    try {
      const count=s.observedTurns;
      if (s.autoTelemetry) {
        // At most once per eight observed completed turns, plus the initial batch.
        // Same-batch identical text lets native delivery deduplicate. No claim that
        // the host discards old footers; cadence bounds new overhead.
        if(s.lastFooter && s.lastFooter.turnCount!==count && count-s.lastFooter.turnCount<(s.uiPrefs?.telemetryInterval??8))return;
        if (!s.lastFooter || s.lastFooter.turnCount!==count) {
          // Store a promise-free snapshot; if parallel hooks race, the first completed
          // snapshot wins and every hook returns the identical text for that batch.
          const coldCache=!!s.coldCachePending;
          const coldOpportunity=coldCache&&shouldAlertPulse(s,await contextPressure(ctx),reclaimableSummary(s),true).triggered;
          const text=s.cues==="off"?await meterLine(ctx,s,{turn:count}):await footer(ctx,s,{coldCache});
          if (!s.lastFooter || s.lastFooter.turnCount!==count) {
            s.lastFooter={turnCount:count,text};
            s.telemetryPrepared++;
            if(coldOpportunity)observeCleanupOpportunity(s,true);
            if(coldCache)s.coldCachePending=false;
          }
        }
        return {additionalContext:s.lastFooter.text};
      }
      if (!s.uiPrefs?.adaptiveTelemetry || s.cues==="off") return;
      if (s.editsPaused){s.lastAlertKey=undefined;s.cleanupOpportunityOpen=false;return;}
      if (s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey) return {additionalContext:s.lastFooter.text};
      const rec=reclaimableSummary(s);
      const pressure=await contextPressure(ctx);
      const alert=shouldAlertPulse(s,pressure,rec,!!s.coldCachePending);
      if(!alert.triggered){s.lastAlertKey=undefined;return;}
      const alertKey=`${alert.reason}:${rec.top.map(r=>r.id).join(",")}:${Math.floor(rec.reclaimableChars/8000)}`;
      if(s.lastAlertKey===alertKey)return;
      const text=await footer(ctx,s,{coldCache:alert.reason==="cold-cache"});
      if (s.lastFooter && s.lastFooter.turnCount===count && s.lastAlertKey) return {additionalContext:s.lastFooter.text};
      s.lastFooter={turnCount:count,text};
      s.lastAlertKey=alertKey;
      s.telemetryPrepared++;
      if(alert.reason==="cold-cache")observeCleanupOpportunity(s,true);
      s.coldCachePending=false;
      return {additionalContext:s.lastFooter.text};
    } catch { return; }
  });
  pi.on("context", (event,ctx) => {
    const s=get(ctx);
    if (!s || s.profile === "off") return;
    // Transcript-file structure (omitted groups, notes, full-scope text) shapes the
    // projection first; tool and assistant overlays then index into that result.
    const r=rt(s);
    r.raw=event.messages;
    const branch=ctx.sessionManager.getBranch();
    const input=s.editsPaused?event.messages:applyStructural(event.messages,branch,readStructural(branch));
    const finish=(messages:typeof event.messages)=>messages===event.messages?undefined:{messages};
    s.active=[];
    const positions=new Map<string,number[]>();
    input.forEach((m,i)=>{if(isResult(m)){s.active.push(m);const list=positions.get(m.toolCallId)??[];list.push(i);positions.set(m.toolCallId,list);}});
    s.layout={messageCount:input.length,positions};
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx))s.assistantGrant=undefined;
    s.assistantDiagnostics=undefined;
    if(assistantAllowed(s,ctx)){
      s.assistantDiagnostics={historicalSameModelMessages:0,textBlocks:0,protectedOrIneligibleTextBlocks:0,unknownProviderPayloadMessages:0,structurallyEligibleBlocks:0,unpairedOrAmbiguousBlocks:0,unmatchedOrDuplicateBlocks:0,eligibleActiveBlocks:0};
      s.assistantRows=assistantCandidates(input,branch,ctx,s.assistantDiagnostics);
    }else s.assistantRows=undefined;
    s.assistantApplied=0;s.assistantReplay=undefined;
    const assistantPositions=new Map<number,AssistantRow[]>();
    for(const row of s.assistantRows??[]){const list=assistantPositions.get(row.index)??[];list.push(row);assistantPositions.set(row.index,list);}
    const scanned=scanContextBranch(branch,positions,!s.editsPaused);
    s.ambiguousIds=scanned.ambiguous;
    s.editedIds=s.editsPaused?undefined:new Set(scanned.edits.keys());
    const stats=s.perf??={promptHits:0,promptMisses:0,promptBypasses:0,contextScans:0,contextMessages:0,branchEntries:0};
    stats.contextScans++;stats.contextMessages+=input.length;stats.branchEntries+=branch.length;
    // Native notes-backed rollover may be represented only by a changed context.
    // Invalidate an export if any selected row is no longer the same active result.
    if(s.transcript && !s.transcriptBusy) {
      const active=new Map(eligible(s).map(m=>[m.toolCallId,m]));
      const stale=[...s.transcript.rows].some(([id,row])=>{
        const m=active.get(id); return !m||m.toolName!==row.tool||digest(textOf(m))!==row.rawHash;
      });
      if(stale) {try {discardTranscript(s);} catch { /* apply still validates every row */ }}
    }
    if(s.editsPaused)return finish(input);
    const edits=scanned.edits;
    if (!edits.size){
      if(ctx.model?.api==="antigravity-acp"&&assistantAllowed(s,ctx))s.assistantReplay={status:"no-assistant-overlays",fullVisibleTextBytes:replayBytes(input),nativeLimitBytes:150000,note:"Approximate visible UTF-8 content, not native replay size."};
      return finish(input);
    }
    // First preserve the existing tool overlay. Apply assistant blocks as a
    // second reversible layer, without mutating the input or native history.
    const base=input.map(m=>{
      if (!isResult(m) || ASSISTANT_ID.test(m.toolCallId) || !textOnly(m) || !edits.has(m.toolCallId) || s.ambiguousIds?.has(m.toolCallId)) return m;
      return {...m,content:[{type:"text" as const,text:edits.get(m.toolCallId)!}]};
    });
    let earliest=base.length, applied=0;
    const transformed=assistantPositions.size===0?base:base.map((m,i)=>{
      const rows=assistantPositions.get(i);
      if(!rows?.some(r=>edits.has(r.id)))return m;
      const valid=new Map(assistantBlocks(m).map(r=>[r.fingerprint,r.blockIndex]));
      let changed=false;
      const content=(m as any).content.map((block:any,j:number)=>{
        const row=rows.find(r=>r.blockIndex===j&&valid.get(r.activeFingerprint??r.fingerprint)===j&&edits.has(r.id));
        if(!row)return block;
        const text=edits.get(row.id)!;
        if(!text.startsWith(`${markerFor(row.id)}\n`)||text.length>=row.text.length)return block;
        earliest=Math.min(earliest,i);applied++;changed=true;
        return {...block,text};
      });
      if(!changed)return m;
      // Preserve native metadata including non-enumerable own properties.
      const descriptors=Object.getOwnPropertyDescriptors(m);
      descriptors.content={...descriptors.content,value:content};
      return Object.create(Object.getPrototypeOf(m),descriptors);
    });
    if(ctx.model?.api==="antigravity-acp"&&assistantAllowed(s,ctx)){
      const full=replayBytes(transformed),suffix=applied?replayBytes(transformed.slice(earliest)):null;
      const limit=150000;
      // A large changed suffix is a conservative reason to bypass the entire
      // assistant overlay, rather than risk a costly rejected replay. Full
      // history may be larger but native checkpoint selection may avoid it.
      const blocked=suffix!==null&&suffix>limit;
      s.assistantReplay={status:blocked?"size-guard-bypassed":applied?"native-reconciliation":"no-assistant-overlays",fullVisibleTextBytes:full,changedSuffixTextBytes:suffix,nativeLimitBytes:limit,earliestChangedMessageIndex:applied?earliest:null,fullReplayMayExceedLimit:full>limit,note:"Approximate visible UTF-8 content, not wire size; native framing, checkpoint selection and replay may differ. Over-limit changed suffix bypasses assistant overlays, retaining saved edits. Native context rollover is an alternative if available."};
      if(blocked)return finish(base);
    }
    s.assistantApplied=applied;
    return finish(transformed);
  });
  // ctx.skills holds the host's Skill objects ({name, description, ...}); the
  // descriptive builder takes "name: description" registry rows.
  function skillRegistryRows(skills:unknown):string[]|undefined {
    if(!Array.isArray(skills))return undefined;
    const rows:string[]=[];
    for(const skill of skills){
      if(typeof skill==="string"){rows.push(skill);continue;}
      if(!skill||typeof skill!=="object")continue;
      const {name,description}=skill as {name?:unknown;description?:unknown};
      if(typeof name==="string"&&typeof description==="string")rows.push(`${name}: ${description.replace(/\s+/g," ").trim()}`);
    }
    return rows;
  }
  pi.on("before_agent_start", async (event,ctx) => {
    const sessionId=ctx?.sessionManager?.getSessionId?.();
    const previousModel=get(ctx)?.lastModel;
    // The model, agent/model rules or session preset may select another preset now.
    const switched=await retarget(ctx)||(!!sessionId&&rebuildNext.delete(sessionId));
    if(sessionId&&isolatedSessions.has(sessionId)){
      // Stock: rebuild once so leaked ancestor or earlier Freehand overrides
      // cannot shape this request.
      if(!isolatedPrompts.delete(sessionId)&&!switched)return;
      const next=await rebuiltPrompt(ctx,event.systemPrompt);
      return next?{systemPrompt:next}:undefined;
    }
    const s=get(ctx);
    if (!s) return;
    if(switched){const next=await rebuiltPrompt(ctx,event.systemPrompt);if(next)event={...event,systemPrompt:next};}
    const currentModel = modelKey(ctx);
    if (previousModel && currentModel && previousModel !== currentModel) s.coldCachePending = true;
    // A native prompt preparation may retry after setActiveTools changes the base.
    // Mark the applied identity only after success; subsequent preparation is idempotent.
    if(s.assistantGrant&&s.assistantGrant!==assistantIdentity(ctx)){s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantReplay=undefined;s.assistantApplied=0;}
    if(s.dynamicGrant&&s.dynamicGrant.model!==modelKey(ctx)) {
      try {await revokeDynamic(s);} catch {notifyUI(ctx,"Freehand: native tool selection did not fully restore on model change; check /freehand dynamic status.","warning");}
    }
    if(!switched && s.savedScope && s.lastModel!==modelKey(ctx)) {
      await restoreProfile(s,ctx,s.savedScope);
      notifyUI(ctx,`Freehand: model profile applied for ${s.lastModel??"unknown model"}: ${s.profile}.`,"info");
    } else if(s.lastModel && currentModel && s.lastModel!==currentModel) {
      await syncNative(s,ctx);
    }
    if (currentModel) s.lastModel = currentModel;
    if (s.profile === "off") {refreshStatus(ctx,s);await refreshPulse(ctx,s);return;}
    const effort=effortStatus(s,ctx);
    const policy = `Freehand is optional; no housekeeping is mandatory. Use help for operations. After a [FH pulse], if candidates are unclear, use freehand_context(action="inspect"). Use freehand_context(action="drop", ids=["<exact id>"]) only for strict stale IDs, freehand_context(action="shorten", id="<exact id>", summary="<faithful summary>") to keep useful evidence, and freehand_context(action="recall", id="<exact id>") before re-running a tool. A model switch leaves a cold cache; the same actions may help. Edits are reversible and may affect cache. Unknown usage is not zero. Preserve user/project constraints; delegate when useful.`;
    const fr=rt(s);
    if(s.contextAccess&&s.contextAccess!=="tool"){
      // Edits made between prompts (by the model's last turn or the user) apply now;
      // a resumed or fresh session gets its file before the first request.
      await adoptPending(s,ctx);
      try {await writeTranscript(s,ctx,fr.written??ctx.sessionManager.getBranch().filter((e:{type?:string;message?:unknown})=>e?.type==="message").map(e=>e.message));}
      catch(e) {fr.status=`transcript write failed: ${String(e)}`;}
    }
    // Remember the request boundary for cache-aware edit timing. Adoption
    // above still sees the previous request's model and timestamp.
    fr.lastRequestModel=currentModel;
    fr.lastRequestAt=Date.now();
    // A final reply with no tool call had no tool_result to carry its meter.
    // Deliver that line with the next prompt; the host places this message
    // right after the user message. Never repeat a turn already metered.
    let meterMessage:{customType:string;content:string;display:false}|undefined;
    if(!s.meter){
      fr.pendingMeter=false;
    } else if(fr.pendingMeter){
      fr.pendingMeter=false;
      const turn=typeof fr.activeTurn==="number"&&Number.isFinite(fr.activeTurn)?fr.activeTurn:Math.max(0,s.observedTurns-1);
      if(fr.lastMeterObservedTurn!==s.observedTurns&&meterDue(s,fr,turn)){
        const text=await meterLine(ctx,s,{turn:s.observedTurns,transcriptStatus:fr.status});
        fr.status=null;fr.meterCache=undefined;fr.lastMeterTurnIndex=turn;fr.lastMeterObservedTurn=s.observedTurns;fr.lastMeterRun=fr.meterRun;s.telemetryPrepared++;
        meterMessage={customType:"freehand-meter",content:text,display:false};
      }
    }
    if (!event.systemPrompt) return meterMessage?{message:meterMessage}:undefined;
    const base=Array.isArray(event.systemPrompt)?event.systemPrompt:[event.systemPrompt];
    const toolVisible=s.contextAccess!=="file";
    const effortHint=toolVisible&&effort.enabled&&effort.allowed.length ? ` Optional: freehand_context action=effort level=<${effort.allowed.join("|")}> adjusts the session reasoning level for subsequent requests; use only if useful.` : "";
    // cues=off and file-only access send no Freehand guidance beyond the prompt itself.
    const guidance=s.cues!=="off"&&toolVisible?[policy+effortHint]:effortHint?[effortHint.trim()]:[];
    if(s.promptMode==="descriptive"){
      const d=buildDescriptivePrompt(base,{transcriptPath:s.contextAccess==="tool"?null:(fr.localUrl??fr.path??null),contextAccess:s.contextAccess??"tool",meter:!!s.meter,projectContext:s.promptProjectContext!==false,skills:s.skillMode,skillBlocks:skillRegistryRows(ctx.skills),transcriptScope:s.transcriptScope});
      s.catalog=[];s.promptReport=undefined;fr.descriptive=d.report;
      refreshStatus(ctx,s);
      return {systemPrompt:[...d.blocks,...guidance],...(meterMessage?{message:meterMessage}:{})};
    }
    fr.descriptive=undefined;
    const {prepared,tactics,report}=prepareCached(s,base,ctx.skills,()=>{
      const prepared=s.skillMode==="catalog" ? prepareCatalog(base,ctx.skills) : {blocks:base,rows:[],status:"full-prompt",diagnostics:undefined};
      const originalChars=base.join("\n").length;
      const tactics=prepareSelectedTactics(prepared.blocks,s.promptMode);
      const preparedChars=tactics.blocks.join("\n").length;
      return {prepared,tactics,report:{mode:s.skillMode,status:prepared.status,skills:prepared.rows.length,originalChars,preparedChars,savedChars:originalChars-preparedChars,diagnostics:prepared.diagnostics,tactics:tactics.report}};
    });
    s.catalog=prepared.rows;s.promptReport=report;
    refreshStatus(ctx,s);
    return {systemPrompt:[...tactics.blocks,...guidance],...(meterMessage?{message:meterMessage}:{})};
  });
  const commandDescription="Freehand v40: menu | agents [main|all|names][=preset],… | agents reset | models <pattern=preset>,… | models none | models reset | preset [auto|stock|native|balanced|autonomous|raw|off|freehand|hybrid] | configure | settings | doctor | perf | explore | statusbar on/off | telemetry ui | telemetry adaptive | telemetry meter | telemetry interval <n> | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | skills full | skills catalog | skills off | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt descriptive | prompt context on/off | prompt | cues on/off | access tool/file/both | transcript | transcript safe/full | compaction | compaction native/last-resort/freehand | compaction reserve <n> | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset";
  async function reloadPluginSettings(ctx:{cwd:string},s:State,path:string|null,saved:readonly NativeSettingChange[]=[],failure?:string) {
    const next=await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host);
    const outcome=(saved.length?`Saved ${saved.map(({key,value})=>`${key} = ${value}`).join(", ")}. `:"")+(failure?`${failure} `:"");
    if(options.nativeSettings&&next.status!=="native")return notifyUI(ctx,`${outcome}Native plugin settings unavailable; live configuration unchanged.`,"warning");
    try {
      const profile=readProfile(path);
      s.nativeSettings=next;s.editsPaused=false;s.assistantGrant=undefined;
      const id=ctx.sessionManager?.getSessionId?.();
      if(id)sessionPresets.delete(id);
      // Saved settings may select another preset, including stock for this session.
      if(await retarget(ctx,true,true)&&id)rebuildNext.add(id);
      if(!get(ctx))return notifyUI(ctx,`${outcome}Saved preferences applied: this session now runs stock OMP.`,failure?"warning":"info");
      resetUI(ctx,s);
      const overrides=saved.filter(({key,value})=>next.preferences[key]!==value);
      const overridden=overrides.length?` ${overrides.map(({key})=>`Effective ${key} is still ${next.preferences[key]??"unset"}`).join("; ")}; check project overrides.`:"";
      return notifyUI(ctx,`${outcome}Saved/native preferences applied; requested discovery=${loadMode(next.preferences)} (registered=${registeredLoadMode}; restart if different). Session-only changes replaced.${overridden}`,failure||overrides.length?"warning":"info");
    } catch(e) {return notifyUI(ctx,`${outcome}Reload failed; inspect /freehand status: ${String(e)}`,"warning");}
  }
  // Settings this session resolves against: live state, else the stock snapshot, else a fresh read.
  async function sessionPreferences(ctx:any,s?:State):Promise<NativePreferences> {
    if(s)return s.nativeSettings?.preferences??{};
    const id=ctx?.sessionManager?.getSessionId?.();
    const snapshot=id?isolatedSessions.get(id):undefined;
    if(snapshot)return snapshot.preferences;
    try {return (await readNativeSettings(ctx.cwd,options.nativeSettings===true,options.readSettings,options.host)).preferences;} catch {return {};}
  }
  // /freehand agents and /freehand models: process-wide overrides that every
  // session re-resolves at its next prompt.
  async function handleRulesCommand(rawArgs:string,ctx:any,s?:State):Promise<unknown> {
    const [word,...rest]=rawArgs.trim().split(/\s+/);
    const kind=word.toLowerCase()==="models"?"models":"agents";
    const value=rest.join(" ").trim();
    const prefs=await sessionPreferences(ctx,s);
    const live=kind==="agents"?liveAgentScope:liveModelRules;
    const label=kind==="agents"?agentScopeLabel(effectiveAgentScope(prefs)):modelRulesLabel(effectiveModelRules(prefs));
    const usage=kind==="agents"?"/freehand agents <main|all|names>[=preset],…":"/freehand models <pattern=preset>,… | none";
    if(!value)return notifyUI(ctx,`Freehand ${kind}: ${label}${live!==null?" (session command override)":""}. Use ${usage}; reset returns to saved settings.`,"info");
    if(value.toLowerCase()==="reset"){
      if(kind==="agents")liveAgentScope=null; else liveModelRules=null;
      rulesEpoch++;
      const saved=kind==="agents"?agentScopeLabel(effectiveAgentScope(prefs)):modelRulesLabel(effectiveModelRules(prefs));
      return notifyUI(ctx,`Freehand ${kind}: ${saved} (saved settings). Each session in this OMP process switches at its next prompt.`,"info");
    }
    if(kind==="agents"){
      const parsed=parseAgentScope(value);
      if("error" in parsed)return notifyUI(ctx,`Freehand agents unchanged: ${parsed.error}`,"warning");
      liveAgentScope=agentScopeLabel(parsed);
    } else {
      const text=value.toLowerCase()==="none"?"":value;
      const parsed=parseModelRules(text);
      if("error" in parsed)return notifyUI(ctx,`Freehand models unchanged: ${parsed.error}`,"warning");
      liveModelRules=parsed.map(rule=>`${rule.pattern}=${rule.preset}`).join(",");
    }
    rulesEpoch++;
    const shown=kind==="agents"?liveAgentScope:modelRulesLabel(effectiveModelRules({}));
    return notifyUI(ctx,`Freehand ${kind}: ${shown}. Each session in this OMP process switches at its next prompt. Save it in /freehand settings to keep it after restart.`,"info");
  }
  // /freehand preset <name>: this session only; beats agent and model rules.
  // auto drops the session preset and returns to the rules.
  async function handlePresetCommand(cmd:string,ctx:any,s?:State):Promise<unknown> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(!id)return notifyUI(ctx,"Session identity unavailable; preset unchanged.","warning");
    const options_=["auto",...RULE_PRESETS];
    let name:string|undefined;
    if(cmd==="preset"){
      const rows=options_.map(value=>({value,label:`${value} — ${value==="auto"?"Follow the Agents and Models rules":SETTING_DOCS.preset.choices[value as RulePreset].description}`}));
      const picked=await choose(ctx,`Session preset (now ${s?.preset??"stock"}${sessionPresets.has(id)?", set for this session":""})`,rows.map(row=>row.label));
      name=rows.find(row=>row.label===picked)?.value;
    } else name=cmd.slice(7).trim();
    if(!name)return;
    if(!options_.includes(name))return notifyUI(ctx,`Presets: ${options_.join(" | ")}. auto follows the agents/models rules. Session only; no new grants.`,"info");
    const detail=name==="auto"?"Return to the preset chosen by the Agents and Models rules.":SETTING_DOCS.preset.choices[name as RulePreset].detail;
    if(cmd==="preset"&&!await confirmUI(ctx,"Apply preset",`Apply ${name} to this session only?\n\n${detail}\n\nNo new permissions. Save it in /freehand settings to keep it.`))return;
    if(name==="auto")sessionPresets.delete(id); else sessionPresets.set(id,name as RulePreset);
    rulesEpoch++;
    try {
      if(await retarget(ctx,true,true))rebuildNext.add(id);
    } catch(e) {return notifyUI(ctx,`Preset failed: ${String(e)}`,"warning");}
    const now=get(ctx);
    return notifyUI(ctx,now?`Preset ${now.preset} applied for this session (${now.profile}). No effort grant created.`:"This session now runs stock OMP. /freehand preset auto returns to the rules.","info");
  }
  // A stock session has no Freehand state; only rule, preset and settings commands work.
  async function handleStockCommand(rawArgs:string,cmd:string,ctx:any):Promise<unknown> {
    const id=ctx?.sessionManager?.getSessionId?.();
    if(cmd==="agents"||cmd.startsWith("agents ")||cmd==="models"||cmd.startsWith("models "))return handleRulesCommand(rawArgs,ctx);
    if(!id||!isolatedSessions.has(id))return notifyUI(ctx,"Freehand is not active for this agent or has not initialized.","warning");
    if(cmd==="preset"||cmd.startsWith("preset "))return handlePresetCommand(cmd,ctx);
    if(cmd==="settings"&&options.nativeSettings&&uiAvailable(ctx)&&(typeof ctx.ui.formDialog==="function"||typeof ctx.ui.select==="function")){
      const snapshot=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
      if(snapshot.status!=="native")return notifyUI(ctx,"Cannot read installed Freehand settings in this OMP session.","warning");
      const changes=await editNativeSettings(ctx,snapshot.preferences);
      if(!changes.length)return;
      const review=formatNativeSettingsReview(snapshot.preferences,changes);
      if(!await confirmUI(ctx,changes.length===1?"Save Freehand plugin setting":"Save Freehand plugin settings",`Save to your OMP user preferences for omp-freehand?\n\n${review}`))return;
      for(const {key,value} of changes){
        try{await writeNativeSetting(ctx.cwd,key,value,options.writeSetting,options.host);}
        catch(e){return notifyUI(ctx,`Freehand could not save ${key}: ${String(e)}`,"warning");}
      }
      isolatedSessions.set(id,await readNativeSettings(ctx.cwd,true,options.readSettings,options.host));
      rulesEpoch++;
      return notifyUI(ctx,`Saved ${changes.map(({key,value})=>`${key} = ${value}`).join(", ")}. This session re-resolves its preset at the next prompt.`,"info");
    }
    const prefs=await sessionPreferences(ctx);
    return notifyUI(ctx,`Freehand: stock OMP for this ${ctx?.agent?.kind==="sub"?`${ctx.agent.name??"sub"} agent`:"session"} (model ${modelKey(ctx)??"unknown"}; agents=${agentScopeLabel(effectiveAgentScope(prefs))}; models=${modelRulesLabel(effectiveModelRules(prefs))}). Use /freehand preset <name>, agents, models or settings.`,"info");
  }
  async function handleCommand(args:string,ctx:any):Promise<unknown> {
      const rawArgs=args.trim();
      const cmd=rawArgs.toLowerCase() || "menu";
      const s=get(ctx);
      if (!s) return handleStockCommand(rawArgs,cmd,ctx);
      if(cmd==="agents"||cmd.startsWith("agents ")||cmd==="models"||cmd.startsWith("models "))return handleRulesCommand(rawArgs,ctx,s);
      const profileLocation=s.profileLocation??{path:null,source:"not-initialized"};
      if(cmd==="menu")return controlCenter(ctx,(next)=>handleCommand(next,ctx),s);
      if (cmd === "status") return notifyUI(ctx,`Freehand v40: ${s.profile}; preset=${s.preset??"inherit"}; agents=${agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences))}; models=${modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences))}; prompt=${s.promptMode}; promptRouting=${promptRouting(s)}; skills=${s.skillMode}; reminders=${s.reminders??"native"}; ttsr=${s.ttsr??"native"}; tracing=${s.intentTracing??"native"}; bashOutput=${s.bashOutput??"native"}; autoPrune=${s.autoPrune??"native"}; meterStyle=${s.meterStyle??"percent"}; editTiming=${s.editTiming??"immediate"}; compaction=${s.compactionMode??"native"}; memory=${s.memoryMode}; telemetry=${telemetryMode(s)}; effort=${effortStatus(s,ctx).ceiling??"off"}; observedTurns=${s.observedTurns}; preparedBatches=${s.telemetryPrepared}; edits=${readEdits(ctx.sessionManager.getBranch()).size}; overlay=${s.editsPaused?"paused":"active"}; assistant=${assistantAllowed(s,ctx)?"on":"off"}; transcript=${s.transcript?"open":"none"}; file=${rt(s).pathKind??(s.contextAccess==="tool"?"off":"pending")}; tools=${pi.getActiveTools().join(", ")}`,"info");
      if (typeof ctx?.waitForIdle === "function") await ctx.waitForIdle();
      if(cmd==="doctor")return notifyUI(ctx,JSON.stringify({version:"40.0.0",preset:s.preset??"inherit",agents:agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences)),models:modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences)),compatibility:compatibility(pi,ctx),nativeSettings:s.nativeSettings??null,nativeOverrides:s.nativeStatus??null,freehandMode:{ttsr:s.ttsr??"native",intentTracing:s.intentTracing??"native",bashOutput:s.bashOutput??"native",autoPrune:s.autoPrune??"native",meterStyle:s.meterStyle??"percent",editTiming:s.editTiming??"immediate",compaction:{mode:s.compactionMode??"native",reserve:s.compactionReserve??95,last:s.nativeStatus?.compaction??null}},promptRouting:promptRouting(s),promptTemplate:s.promptTemplate??null,promptTemplateReason:s.promptTemplateReason??null,profileLocation,requestedLoadMode:registeredLoadMode,presentation:"not-wire-verified",notes:["Plugin settings snapshot; restart or explicit reload after edits.","Session-only native overrides are listed in nativeOverrides and restored on plugin off/shutdown.","FreeHand compaction uses a fixed contextWindow-16384 token threshold and pins providers.cacheWarmingStrategy=keepalive; last-resort keeps the percent reserve; both disable idle compaction.","autoPrune=off disables OMP's cache-aware stale-read and useless-result pruning; presets keep it native.","Descriptive mode writes freehand-system-prompt.md in the transcript root and registers one exact provider/model pattern; a missing host registry falls back to per-turn filtering.","Legacy exact-model grants stay scoped; no permissions are changed.","Native Shake public editing API is not integrated.","Provider and child usage can be absent."]},null,2),"info");
      if(cmd==="perf") {
        const totalCalls=Object.values(s.perf?.actions??{}).reduce((a,b)=>a+b,0);
        return notifyUI(ctx,JSON.stringify({counters:s.perf??{},usageSummary:{totalCalls,missedOpportunities:s.perf?.missedOpportunities??0,cleanupOpportunityOpen:!!s.cleanupOpportunityOpen,reclaimableChars:reclaimableSummary(s).reclaimableChars,telemetryMode:telemetryMode(s)},cacheEnabled:s.uiPrefs?.promptCache!==false,cached:!!s.promptCache,scope:"Local projection work only; not model token/time savings. No polling or cached mutable journal."},null,2),"info");
      }
      if(cmd==="settings"&&options.nativeSettings&&uiAvailable(ctx)&&(typeof ctx.ui.formDialog==="function"||typeof ctx.ui.select==="function")){
        const snapshot=await readNativeSettings(ctx.cwd,true,options.readSettings,options.host);
        if(snapshot.status!=="native")return notifyUI(ctx,"Cannot read installed Freehand settings in this OMP session. Run /freehand settings status for diagnostics or /freehand configure for session-only changes.","warning");
        let bindingsChanged=false;
        const changes=await editNativeSettings(ctx,snapshot.preferences,{model:modelKey(ctx),snapshot:s.profile!=="off"?sessionSnapshot(s,modelKey(ctx)):null,read:()=>readProfile(profileLocation.path),write:p=>{bindingsChanged=true;if(p)saveProfile(p,profileLocation.path);else if(profileLocation.path){try{unlinkSync(profileLocation.path);}catch(e:any){if(e?.code!=="ENOENT")throw e;}}}});
        if(bindingsChanged){
          const saved=readProfile(profileLocation.path);
          s.savedScope=saved?.onlyModel?saved:undefined;
          await restoreProfile(s,ctx,saved);
          notifyUI(ctx,`Freehand model bindings saved. ${modelKey(ctx)??"Current model"}: ${s.profile==="off"?"stock OMP":"Freehand "+s.profile}.`,"info");
        }
        if(!changes.length)return;
        const review=formatNativeSettingsReview(snapshot.preferences,changes);
        if(!await confirmUI(ctx,changes.length===1?"Save Freehand plugin setting":"Save Freehand plugin settings",`Save to your OMP user preferences for omp-freehand?\n\n${review}\n\nReloading replaces session-only Freehand changes; discovery changes require restart.`))return;
        for(const [index,{key,value}] of changes.entries()){
          try{await writeNativeSetting(ctx.cwd,key,value,options.writeSetting,options.host);}
          catch(e){
            const failure=`Freehand could not save ${key}: ${String(e)}`;
            if(index===0)return notifyUI(ctx,failure,"warning");
            return reloadPluginSettings(ctx,s,profileLocation.path,changes.slice(0,index),`${failure}. No remaining settings were attempted.`);
          }
        }
        return reloadPluginSettings(ctx,s,profileLocation.path,changes);
      }
      if(cmd==="settings"||cmd==="settings status"){
        return notifyUI(ctx,JSON.stringify({settings:s.nativeSettings??null,live:{preset:s.preset??"inherit",agents:agentScopeLabel(effectiveAgentScope(s.nativeSettings?.preferences)),models:modelRulesLabel(effectiveModelRules(s.nativeSettings?.preferences)),prompt:s.promptMode,tools:s.profile,telemetry:telemetryMode(s),interval:s.uiPrefs?.telemetryInterval??8,pressureThreshold:s.uiPrefs?.pressureThreshold??60,editsPaused:!!s.editsPaused},path:profileLocation.path,note:"/freehand settings opens the persistent Freehand editor in interactive OMP; /freehand configure changes only this session. Use /freehand settings reload after changes made outside Freehand. Discovery changes require restart. Native settings cannot grant effort control."},null,2),"info");
      }
      if(cmd==="settings reload")return reloadPluginSettings(ctx,s,profileLocation.path);
      if(cmd==="preset"||cmd.startsWith("preset "))return handlePresetCommand(cmd,ctx,s);
      if(cmd==="configure"){
        const category=await choose(ctx,"Freehand session configuration",["Prompt style","Project context in descriptive prompt","Tool profile","Context access","Transcript scope","Skill exposure","Memory exposure","Telemetry","Meter style","Edit timing","Cues","Reminders","TTSR","Intent tracing","Bash output","Auto-prune","Compaction","Effort grant","Context editing","Status indicator"]);
        const choices:Record<string,{prefix:string;values:string[];doc?:DocumentedSetting;docValue?:Record<string,string>}>={"Prompt style":{prefix:"prompt",values:["normal","minimal","freehand","raw","descriptive"],doc:"promptMode"},"Project context in descriptive prompt":{prefix:"prompt context",values:["on","off"],doc:"promptProjectContext",docValue:{on:"true",off:"false"}},"Tool profile":{prefix:"tools",values:["native","hybrid","bash"],doc:"toolProfile"},"Context access":{prefix:"access",values:["tool","file","both"],doc:"contextAccess"},"Transcript scope":{prefix:"transcript",values:["safe","full"],doc:"transcriptScope"},"Skill exposure":{prefix:"skills",values:["catalog","full","off"],doc:"skillMode"},"Memory exposure":{prefix:"memory",values:["native","lean"],doc:"memoryMode"},"Telemetry":{prefix:"telemetry",values:["manual","auto","adaptive","ui","meter"],doc:"telemetry"},"Meter style":{prefix:"meterStyle",values:["freehand","percent"],doc:"meterStyle"},"Edit timing":{prefix:"editTiming",values:["immediate","cache-aware"],doc:"editTiming"},"Cues":{prefix:"cues",values:["on","off"],doc:"cues"},"Reminders":{prefix:"reminders",values:["native","off"],doc:"reminders"},"TTSR":{prefix:"ttsr",values:["native","off"],doc:"ttsr"},"Intent tracing":{prefix:"intentTracing",values:["native","off"],doc:"intentTracing"},"Bash output":{prefix:"bashOutput",values:["native","raw"],doc:"bashOutput"},"Auto-prune":{prefix:"autoPrune",values:["native","off"],doc:"autoPrune"},"Compaction":{prefix:"compaction",values:["native","last-resort","freehand"],doc:"compaction"},"Effort grant":{prefix:"effort",values:["off",...effortChoices(ctx)]},"Context editing":{prefix:"edits",values:["pause","resume"],doc:"contextEditing",docValue:{pause:"paused",resume:"enabled"}},"Status indicator":{prefix:"statusbar",values:["on","off"],doc:"statusIndicator",docValue:{on:"true",off:"false"}}};
        const row=choices[category];
        // "value — what it does", from the same text as /freehand settings.
        const docChoices:Record<string,{description:string}>|undefined=row.doc?(SETTING_DOCS[row.doc] as SettingDoc).choices:undefined;
        const labels=row.values.map(value=>{const choice=docChoices?.[row.docValue?.[value]??value];return {value,label:choice?`${value} — ${choice.description}`:value};});
        const picked=await choose(ctx,row.doc?`${category} — ${SETTING_DOCS[row.doc].help}`:category,labels.map(item=>item.label));
        const value=labels.find(item=>item.label===picked)?.value;if(!value)return;
        if(category==="Effort grant"&&value!=="off"&&!await confirmUI(ctx,"Grant reasoning control",`Allow this exact model (${modelKey(ctx)??"unknown"}) to change session effort up to ${value}? This is not a spending limit.`))return;
        if(category==="Tool profile"&&!await confirmUI(ctx,"Change tool profile",`Apply ${value} to the current native selection? OMP permissions still apply.`))return;
        return handleCommand(`${row.prefix} ${value}`,ctx);
      }
      if(cmd==="statusbar on"||cmd==="statusbar off"){s.uiPrefs={...s.uiPrefs??effectiveUi({}),statusIndicator:cmd.endsWith("on")};return notifyUI(ctx,`Freehand status indicator ${cmd.endsWith("on")?"on":"off"} (session only).`,"info");}
      if(cmd.startsWith("telemetry interval ")){const n=Number(cmd.slice("telemetry interval ".length));if(!Number.isInteger(n)||n<1||n>128)return notifyUI(ctx,"Choose an integer 1–128.","warning");s.uiPrefs={...s.uiPrefs??effectiveUi({}),telemetryInterval:n};s.lastFooter=undefined;s.lastUiPulse=undefined;return notifyUI(ctx,`Telemetry interval ${n} observed turns (session only).`,"info");}
      if(cmd==="explore"){
        if(!uiAvailable(ctx)||typeof ctx.ui.select!=="function")return notifyUI(ctx,"Interactive UI unavailable. Use freehand_context history/groups/recall or native history://.","info");
        const mode=await choose(ctx,"Context explorer",["Group by turn","Group by batch","Search recorded text","Restore saved overlay"]);if(!mode)return;
        let branch=ctx.sessionManager.getBranch();const edits=readEdits(branch);
        if(mode==="Search recorded text"){
          if(typeof ctx.ui.input!=="function")return notifyUI(ctx,"Native text input unavailable.","warning");
          const q=await ctx.ui.input("Literal search query (current branch)");if(!q)return;
          let offset=0;for(let pages=0;pages<100;pages++){const result=historySearch(ctx.sessionManager.getBranch(),q,offset);const rows=(result as any).results??[];if(!rows.length)return notifyUI(ctx,`No further matches. ${(result as any).coverage??(result as any).status}.`,"info");const labels=rows.map((x:any,i:number)=>`${i+1}. ${safeText(x.role,30)} · ${safeText(x.excerpt,100).replace(/\n/g," ")}`);if((result as any).nextOffset!==null)labels.push("Next page");const picked=await choose(ctx,`History search (${(result as any).coverage})`,labels);if(!picked)return;if(picked==="Next page"){offset=(result as any).nextOffset;continue;}return notifyUI(ctx,safeText(rows[labels.indexOf(picked)].excerpt,400),"info");}return;
        }
        if(mode==="Restore saved overlay"){
          const ids=[...edits.keys()].filter(x=>!ASSISTANT_ID.test(x));if(!ids.length)return notifyUI(ctx,"No saved tool-result overlays.","info");let off=0,selected:string|undefined;for(let p=0;p<100;p++){const page=ids.slice(off,off+25),labels=page.map((id,i)=>`${i+1}. ${safeText(id,160)}`);if(off+25<ids.length)labels.push("Next page");const picked=await choose(ctx,"Restore exact saved result ID",labels);if(!picked)return;if(picked==="Next page"){off+=25;continue;}selected=page[labels.indexOf(picked)];break;}if(!selected||!await confirmUI(ctx,"Restore overlay",`Restore original active result for ${safeText(selected,160)}? Does not reinsert compacted history.`))return;
          if(s.transcriptBusy||!readEdits(ctx.sessionManager.getBranch()).has(selected))return notifyUI(ctx,"Overlay no longer available or edit operation busy.","warning");
          s.transcriptBusy=true;try{discardTranscript(s);await pi.appendEntry(BATCH_ENTRY,{edits:[{id:selected,replacement:null}]});s.editedIds?.delete(selected);return notifyUI(ctx,"Saved overlay cleared; original journal unchanged.","info");}finally{s.transcriptBusy=false;}
        }
        const groupMode=mode==="Group by turn"?"turn":"batch";let offset=0;
        for(let pages=0;pages<100;pages++){
          branch=ctx.sessionManager.getBranch();const listing:any=contextGroups(s,branch,readEdits(branch),groupMode,undefined,offset);const rows=listing.groups??[];
          if(!rows.length)return notifyUI(ctx,`No active groups (${listing.status}); run a normal request first or resume edits.`,"info");
          const labels=rows.map((g:any,i:number)=>`${i+1}. ${safeText(g.id,100)} · ${g.eligibleResults} results · ${g.visibleChars} chars`);if(listing.nextOffset!==null)labels.push("Next page");
          const picked=await choose(ctx,`Context groups · ${groupMode}`,labels);if(!picked)return;if(picked==="Next page"){offset=listing.nextOffset;continue;}
          const gid=rows[labels.indexOf(picked)].id;let rowOffset=0;
          for(let inner=0;inner<100;inner++){
            const currentBranch=ctx.sessionManager.getBranch(),detail:any=contextGroups(s,currentBranch,readEdits(currentBranch),groupMode,gid,rowOffset),rs=detail.results??[];if(!rs.length)return notifyUI(ctx,"Group unavailable or no further rows.","info");
            const names=rs.map((x:any,i:number)=>`${i+1}. ${safeText(x.tool,40)} · ${x.visibleChars}/${x.chars} chars · ${safeText(x.id,100)}`);if(detail.nextOffset!==null)names.push("Next page");const row=await choose(ctx,`Group ${safeText(gid,100)}`,names);if(!row)return;if(row==="Next page"){rowOffset=detail.nextOffset;continue;}
            const target=rs[names.indexOf(row)],originals=ctx.sessionManager.getBranch().filter((e:any)=>e.type==="message"&&isResult(e.message)&&e.message.toolCallId===target.id);if(originals.length!==1)return notifyUI(ctx,"Original no longer uniquely identifiable.","warning");
            return notifyUI(ctx,`Recorded original (preview; ${target.chars} chars):\n${safeText(textOf(originals[0].message),1800)}`,"info");
          }return;
        }return;
      }

      if(cmd==="edits"||cmd==="edits status") return notifyUI(ctx,JSON.stringify({mode:s.editsPaused?"paused":"active",saved:readEdits(ctx.sessionManager.getBranch()).size,note:"Pause bypasses only Freehand context edits in this loaded session. No journal deletion, retry, or compaction. Restart resumes the overlay."},null,2),"info");
      if(cmd==="edits pause"||cmd==="edits resume") {
        if(s.transcriptBusy)return notifyUI(ctx,"A context edit operation is in progress; try again when idle.","warning");
        try {discardTranscript(s);} catch {return notifyUI(ctx,"Temporary transcript cleanup failed; discard it before switching overlay mode.","warning");}
        s.editsPaused=cmd.endsWith("pause");
        if(s.editsPaused){s.editedIds=undefined;s.cleanupOpportunityOpen=false;}
        return notifyUI(ctx,`Freehand context overlay ${s.editsPaused?"paused; original active messages will be used on subsequent requests":"resumed; saved edits apply on subsequent requests"}. No provider retry or history change triggered.`,"info");
      }
      if(cmd==="assistant"||cmd==="assistant status")return notifyUI(ctx,JSON.stringify({enabled:assistantAllowed(s,ctx),model:modelKey(ctx),api:ctx.model?.api??null,replay:s.assistantReplay??null,recovery:s.assistantRecovery??null,saved:[...readEdits(ctx.sessionManager.getBranch()).keys()].filter(id=>ASSISTANT_ID.test(id)).length,note:"Experimental, session/model scoped; not saved to profile. On re-enables saved eligible assistant overlays. Off bypasses them without deleting them. Normal reset/restore clears them."},null,2),"info");
      if(cmd==="assistant on"||cmd==="assistant off"){
        if(s.transcriptBusy)return notifyUI(ctx,"A context operation is in progress.","warning");
        if(cmd.endsWith("off")){s.assistantGrant=undefined;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantApplied=0;s.assistantReplay=undefined;return notifyUI(ctx,"Assistant overlays disabled; saved entries retained, originals used for subsequent requests.","info");}
        if(s.profile==="off"||!assistantIdentity(ctx))return notifyUI(ctx,"Assistant editing requires active Freehand and a known model/API identity. No change made.","warning");
        s.assistantGrant=assistantIdentity(ctx)!;s.assistantRows=undefined;s.assistantDiagnostics=undefined;s.assistantRecovery=undefined;s.assistantReplay=undefined;s.assistantApplied=0;
        return notifyUI(ctx,"Experimental assistant editing enabled for this loaded model/session; existing eligible saved overlays may reapply. Use assistant_inspect after the next request. Not saved to profile.","info");
      }
      if(cmd==="interventions"||cmd==="interventions status") {
        let settings:Record<string,unknown>|null=null;
        let registryStatus="unavailable";
        try {
          // OMP's registry lookup, passed in by the plugin entry; read this
          // session's own settings scope (including session-only overrides).
          const lookup=options.host?.lookup;
          const scope=options.host?.findScopedSettings?.(ctx.cwd);
          if(scope&&typeof lookup==="function") {settings=readInterventionSettings(scope,lookup);registryStatus="read-only";}
        } catch { /* no fallback reads or settings writes */ }
        const counts=s.interventionCounts??{};
        return notifyUI(ctx,JSON.stringify({model:modelKey(ctx),profile:s.profile,registryStatus,settings,
          observedEvents:{ttsrTriggered:counts.ttsr_triggered??0,todoReminder:counts.todo_reminder??0,autoCompactionStart:counts.auto_compaction_start??0,autoRetryStart:counts.auto_retry_start??0},
          scope:"Observed main-session event emissions while Freehand is active, since load or last session/branch transition; across model changes. Not historical counts, actual warning counts, or a cost ledger.",
          nativeControls:{advisor:"/advisor status; /advisor on; /advisor off",subagentAdvisor:"/agents (per-agent advisor)",other:"/settings"},
          note:"Read-only effective settings, not proof of runtime activity. Advisor roster and per-rule overrides may differ; mid-run nudges and hidden capture calls are not fully covered by events. Ratchet is a callable feature, not automatic intervention. Parent overrides may be inherited by children; Freehand writes only the session-only overrides listed in /freehand doctor nativeOverrides and does not suppress events."},null,2),"info");
      }
      if(cmd==="compaction"||cmd==="compaction status") return notifyUI(ctx,JSON.stringify({freehand:{mode:s.compactionMode??"native",reserve:s.compactionReserve??95,last:s.nativeStatus?.compaction??null,note:"last-resort applies session-only compaction.thresholdPercent=reserve; freehand applies a fixed compaction.thresholdTokens=contextWindow-16384. Both disable idle compaction and pin providers.cacheWarmingStrategy=keepalive. Manual /compact and overflow recovery stay native; compaction.enabled is untouched."},nativeOverrides:s.nativeStatus??null,nativeContext:nativeContextStatus(s,ctx)},null,2),"info");
      if(cmd==="compaction native"||cmd==="compaction last-resort"||cmd==="compaction freehand"){
        s.compactionMode=cmd.endsWith("native")?"native":cmd.endsWith("freehand")?"freehand":"last-resort";
        await syncNative(s,ctx);
        const last=s.nativeStatus?.compaction;
        const detail=s.compactionMode==="last-resort"?` (native threshold ${s.compactionReserve??95}%, idle compaction off)`:s.compactionMode==="freehand"?last?.fallback?` (context window unknown; last-resort reserve ${s.compactionReserve??95}% used)`:` (fixed threshold ${last?.thresholdTokens??"unknown"} tokens, idle compaction off)`:"";
        return notifyUI(ctx,`Freehand compaction: ${s.compactionMode}${detail}. Session only.`,"info");
      }
      if(cmd.startsWith("compaction reserve ")){const n=Number(cmd.slice("compaction reserve ".length));if(!Number.isInteger(n)||n<50||n>99)return notifyUI(ctx,"Choose an integer 50–99.","warning");s.compactionReserve=n;await syncNative(s,ctx);return notifyUI(ctx,`Freehand compaction reserve: ${n}%. Session only.`,"info");}
      if(cmd==="discovery"||cmd==="discovery status")return notifyUI(ctx,JSON.stringify({requestedLoadMode:registeredLoadMode,selected:pi.getActiveTools().includes(TOOL),nativeMode:"not-inspected",note:"Startup setting or OMP_FREEHAND_DISCOVERABLE=1/0. Native OMP determines presentation and approval; selection does not prove direct schema exposure. Restart required."},null,2),"info");
      if(cmd==="pulse")return notifyUI(ctx,await footer(ctx,s),"info");
      if(cmd==="resources") return notifyUI(ctx,JSON.stringify(resourceLedger(ctx),null,2),"info");
      if(cmd==="resources tree") return notifyUI(ctx,JSON.stringify(treeResources(ctx),null,2),"info");
      if(cmd==="profile" || cmd==="profile status") {
        try {return notifyUI(ctx,JSON.stringify({path:profileLocation.path,saved:readProfile(profileLocation.path),nativeSettings:s.nativeSettings,note:"Exact model profiles apply at startup and at the next normal user prompt after a model change; unmatched models are off. Up to 16 exact bindings. Global save replaces all bindings. Live changes are not saved automatically. Mid-loop retries are not profile boundaries."},null,2),"info");}
        catch(e) {return notifyUI(ctx,`Profile unavailable: ${String(e)}`,"warning");}
      }
      if(cmd==="profile save" || cmd==="profile save model") {
        try {
          const onlyModel=cmd==="profile save model"?modelKey(ctx):null;
          if(cmd==="profile save model"&&!onlyModel) return notifyUI(ctx,"Current model identity unavailable; profile not saved.","warning");
          effortStatus(s,ctx); // Clear a stale model-specific grant before saving.
          const snapshot=sessionSnapshot(s,onlyModel);
          if(onlyModel) {
            const previous=readProfile(profileLocation.path);
            const others=previous?.onlyModel?scopedRows(previous).filter(row=>row.onlyModel!==onlyModel):[];
            if(others.length>=16) throw new Error("Maximum 16 model bindings; use profile save to replace with a global profile or profile forget to clear.");
            if(others.length) snapshot.modelProfiles=others;
          }
          saveProfile(snapshot,profileLocation.path);
          s.savedScope=onlyModel?snapshot:undefined;
          s.lastModel=modelKey(ctx);
          return notifyUI(ctx,`Freehand preferences saved: ${profileLocation.path}. Native settings may override non-authorization fields on restart. UI-only mode/interval are native settings, not legacy profile fields. ${onlyModel?`Exact model binding: ${onlyModel}; unmatched models off.`:"Global profile; previous model bindings replaced."} Any effort permission is exact-model only.`,"info");
        } catch(e) {return notifyUI(ctx,`Profile save failed: ${String(e)}`,"warning");}
      }
      if(cmd==="profile apply") {
        try {
          const saved=readProfile(profileLocation.path);
          if(!saved)return notifyUI(ctx,"No saved Freehand profile.","warning");
          await restoreProfile(s,ctx,saved);
          s.savedScope=saved.onlyModel?saved:undefined;
          return notifyUI(ctx,`Freehand saved profile applied: ${s.profile}; prompt=${s.promptMode}.`,"info");
        } catch(e) {return notifyUI(ctx,`Profile apply failed: ${String(e)}`,"warning");}
      }
      if(cmd==="profile forget") {
        try {if(!profileLocation.path)throw new Error("Scoped profile path unavailable");unlinkSync(profileLocation.path);} catch(e:any) {if(e?.code!=="ENOENT")return notifyUI(ctx,`Profile removal failed: ${String(e)}`,"warning");}
        s.savedScope=undefined;
        return notifyUI(ctx,"Saved Freehand profile cleared. Current session unchanged; future starts use native settings or context-only defaults.","info");
      }
      if(cmd==="dynamic"||cmd==="dynamic status")return notifyUI(ctx,JSON.stringify(dynamicStatus(s,ctx),null,2),"info");
      if(cmd==="dynamic off") {
        try {await revokeDynamic(s);return notifyUI(ctx,"Dynamic tool grant revoked; session additions removed from native selection.","info");}
        catch(e){return notifyUI(ctx,`Dynamic revoke incomplete: ${String(e)}`,"warning");}
      }
      if(cmd.startsWith("dynamic allow ")) {
        try {
          const key=modelKey(ctx);
          if(!key||!isRestricted(s.profile))throw new Error("Use hybrid, bash or custom first");
          const names=validateCustomTools(rawArgs.slice("dynamic allow ".length).split(",").map(t=>t.trim()));
          const registered=registeredNames(), current=pi.getActiveTools();
          if(!current.includes(TOOL))throw new Error("Freehand not active in native selection");
          const missing=names.filter(t=>!s.original.includes(t)||!registered.has(t));
          if(missing.length)throw new Error(`Not in original native selection and live registry: ${missing.join(", ")}`);
          // Replacing a grant is explicit and removes only our earlier additions.
          await revokeDynamic(s);
          s.dynamicGrant={model:key,names,added:new Set()};
          return notifyUI(ctx,JSON.stringify(dynamicStatus(s,ctx),null,2),"info");
        } catch(e){return notifyUI(ctx,`Dynamic grant unchanged or revoke incomplete: ${String(e)}`,"warning");}
      }
      if(cmd==="tools") return notifyUI(ctx,JSON.stringify(toolStatus(s),null,2),"info");
      if(cmd==="tools custom" || cmd.startsWith("tools custom ")) {
        try {
          const selected=cmd==="tools custom"?undefined:validateCustomTools(rawArgs.slice("tools custom ".length).split(",").map(t=>t.trim()));
          await apply(s,"custom",selected);
          return notifyUI(ctx,JSON.stringify(toolStatus(s),null,2),"info");
        } catch(e) {return notifyUI(ctx,`Cannot change custom toolset: ${String(e)}`,"warning");}
      }
      const selection:Profile|undefined=cmd==="tools native"?"context":cmd==="tools hybrid"?"hybrid":cmd==="tools bash"?"bash":cmd==="off"||cmd==="context"||cmd==="hybrid"||cmd==="bash"?cmd:undefined;
      if(selection) {
        if(selection==="off") { try{discardTranscript(s);}catch(e){return notifyUI(ctx,`Cannot clean transcript: ${String(e)}`,"warning");} }
        const previousProfile=s.profile;
        await syncNative(s,ctx,selection);
        try{await apply(s,selection);}catch(e){await syncNative(s,ctx,previousProfile);return notifyUI(ctx,`Cannot change Freehand toolset: ${String(e)}`,"warning");}
        if(selection==="off") s.effortGrant=undefined;
        return notifyUI(ctx,`Freehand: ${selection}. Applies to following requests. /freehand tools for active tool names.`,"info");
      }
      if (cmd === "memory") return notifyUI(ctx,JSON.stringify(memoryStatus(s),null,2),"info");
      if (cmd === "memory native" || cmd === "memory lean") {
        const previous=s.memoryMode;
        s.memoryMode=cmd.endsWith("native")?"native":"lean";
        try { if(s.profile==="hybrid") await apply(s,"hybrid"); }
        catch(e) { s.memoryMode=previous; return notifyUI(ctx,`Cannot change memory tool selection: ${String(e)}`,"warning"); }
        return notifyUI(ctx,JSON.stringify(memoryStatus(s),null,2),"info");
      }
      if (cmd === "effort" || cmd.startsWith("effort ")) {
        if(cmd==="effort") return notifyUI(ctx,JSON.stringify(effortStatus(s,ctx),null,2),"info");
        const value=cmd.slice(7).trim();
        if(value==="off") {
          s.effortGrant=undefined;
          return notifyUI(ctx,"Freehand effort control off. Current session level unchanged; use OMP's native effort selector to change it.","info");
        }
        if(s.profile==="off" || !isEffort(value)) return notifyUI(ctx,"Enable Freehand first; choose a concrete ceiling: minimal, low, medium, high, xhigh, max.","warning");
        const key=modelKey(ctx), supported=effortChoices(ctx), current=pi.getThinkingLevel();
        if(!key || !isEffort(current) || !supported.some(e=>EFFORTS.indexOf(e)<=EFFORTS.indexOf(value))) return notifyUI(ctx,"No eligible concrete model effort metadata for that ceiling. Leave OMP in control.","warning");
        s.effortGrant={modelKey:key,ceiling:value};
        return notifyUI(ctx,`Freehand effort enabled for ${key}; ceiling=${value}; current unchanged (${current}). This grants session-level changes, not a spending limit. /freehand effort off revokes access.`,"info");
      }
      if (cmd === "telemetry meter") {
        s.meter=true;s.autoTelemetry=false;
        s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:false,adaptiveTelemetry:false,...(typeof s.nativeSettings?.preferences?.telemetryInterval!=="number"?{telemetryInterval:1}:{})};
        rt(s).meterCache=undefined;rt(s).lastMeterTurnIndex=undefined;s.lastFooter=undefined;s.lastAlertKey=undefined;resetUI(ctx,s);
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand telemetry: meter (one neutral line every ${s.uiPrefs.telemetryInterval} turn(s), delivered as passive context after the turn's tool results; no advice).`,"info");
      }
      if (cmd === "telemetry auto" || cmd === "telemetry manual" || cmd==="telemetry ui" || cmd === "telemetry adaptive") {
        const adaptive=cmd==="telemetry adaptive";
        s.meter=false;rt(s).meterCache=undefined;rt(s).lastMeterTurnIndex=undefined;
        s.autoTelemetry=cmd==="telemetry auto";
        s.uiPrefs={...s.uiPrefs??effectiveUi({}),uiTelemetry:cmd==="telemetry ui",adaptiveTelemetry:adaptive};
        s.lastFooter=undefined;
        s.lastAlertKey=undefined;
        resetUI(ctx,s);
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand telemetry: ${adaptive?"adaptive (model-visible only on flagged pressure or cold cache)":s.uiPrefs.uiTelemetry?"UI-only (no model tokens)":s.autoTelemetry?"auto (passive tool-result context)":"manual (meter)"}.`,"info");
      }
      if (cmd === "cues on" || cmd === "cues off") {
        s.cues=cmd==="cues on"?"on":"off";s.lastFooter=undefined;s.lastAlertKey=undefined;
        return notifyUI(ctx,`Freehand cues: ${s.cues}. ${s.cues==="off"?"No policy line and no advice in pulses; prompt and meter stay descriptive.":"Policy line and pulse advice enabled."} Applies to following requests.`,"info");
      }
      if (cmd === "access tool" || cmd === "access file" || cmd === "access both") {
        const previous=s.contextAccess;
        s.contextAccess=cmd.slice(7) as "tool"|"file"|"both";
        await syncNative(s,ctx);
        try {await apply(s,s.profile);}
        catch(e) {s.contextAccess=previous;await syncNative(s,ctx);return notifyUI(ctx,`Context access unchanged: ${String(e)}`,"warning");}
        return notifyUI(ctx,`Freehand context access: ${s.contextAccess}. ${s.contextAccess==="tool"?"freehand_context tool only.":`Transcript file ${rt(s).path??"is written after the next turn"}${s.contextAccess==="file"?"; freehand_context hidden":"; freehand_context also available"}.`} Prompt changes apply at the next user prompt.`,"info");
      }

      if (cmd === "transcript" || cmd === "transcript status") {
        const fr=rt(s);
        return notifyUI(ctx,JSON.stringify({access:s.contextAccess??"tool",scope:s.transcriptScope??"safe",path:fr.path??null,location:fr.pathKind??null,address:fr.localUrl??fr.path??null,written:!!fr.lastDoc,entries:fr.lastDoc?.entries.length??0,lastStatus:fr.status??null,paused:!!s.editsPaused,note:"Accepted edits are journaled and reversible (/freehand reset clears tool-result edits). Invalid edits are rejected whole and reported in the meter line."},null,2),"info");
      }
      if (cmd === "transcript safe" || cmd === "transcript full") {
        s.transcriptScope=cmd.endsWith("full")?"full":"safe";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand transcript scope: ${s.transcriptScope}. The file is rewritten after the next turn.`,"info");
      }
      if (cmd === "skills full" || cmd === "skills catalog" || cmd === "skills off") {
        s.skillMode=cmd.endsWith("catalog")?"catalog":cmd.endsWith("off")?"off":"full";
        s.catalog=[]; s.promptReport=undefined;
        await syncNative(s,ctx);
        const nativeNote=s.skillMode==="off"?" Native prompt skill listing is disabled for this session (skill:// stays available); it takes effect at the next base-prompt rebuild, and the descriptive prompt omits skills immediately.":" Native prompt skill listing is left to OMP; a stale base prompt updates at the next rebuild.";
        return notifyUI(ctx,`Freehand skills: ${s.skillMode}. Applies at next user prompt.${nativeNote}`,"info");
      }
      if (cmd === "reminders" || cmd === "reminders status") return notifyUI(ctx,`Freehand reminders: ${s.reminders??"native"}. native leaves OMP todo reminders and mid-run nudges on; off disables both for this session via native overrides.`,"info");
      if (cmd === "reminders native" || cmd === "reminders off") {
        s.reminders=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand reminders: ${s.reminders}. ${s.reminders==="off"?"Native todo reminders and mid-run nudges disabled for this session.":"Native todo reminders left on."}`,"info");
      }
      if (cmd === "ttsr" || cmd === "ttsr status") return notifyUI(ctx,`Freehand TTSR: ${s.ttsr??"native"}. native leaves OMP stream rules on; off sets ttsr.enabled=false for this session.`,"info");
      if (cmd === "ttsr native" || cmd === "ttsr off") {
        s.ttsr=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand TTSR: ${s.ttsr}. ${s.ttsr==="off"?"Native stream rules disabled for this session.":"Native stream rules left on."}`,"info");
      }
      if (cmd === "intenttracing" || cmd === "intenttracing status") return notifyUI(ctx,`Freehand intent tracing: ${s.intentTracing??"native"}. native keeps OMP's per-call intent prompt; off sets tools.intentTracing=false for this session.`,"info");
      if (cmd === "intenttracing native" || cmd === "intenttracing off") {
        s.intentTracing=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand intent tracing: ${s.intentTracing}. ${s.intentTracing==="off"?"Native intent-tracing prompts disabled for this session.":"Native intent-tracing prompts left on."}`,"info");
      }
      if (cmd === "bashoutput" || cmd === "bashoutput status") return notifyUI(ctx,`Freehand bash output: ${s.bashOutput??"native"}. native keeps the shell minimizer and column cap; raw disables both for this session.`,"info");
      if (cmd === "bashoutput native" || cmd === "bashoutput raw") {
        s.bashOutput=cmd.endsWith("raw")?"raw":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand bash output: ${s.bashOutput}. ${s.bashOutput==="raw"?"Shell minimizer and per-line column cap disabled for this session.":"Native shell output handling left on."}`,"info");
      }
      if (cmd === "autoprune" || cmd === "autoprune status") return notifyUI(ctx,`Freehand auto-prune: ${s.autoPrune??"native"}. native keeps OMP's cache-aware stale-read and useless-result pruning; off disables both for this session (only the model prunes).`,"info");
      if (cmd === "autoprune native" || cmd === "autoprune off") {
        s.autoPrune=cmd.endsWith("off")?"off":"native";
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand auto-prune: ${s.autoPrune}. ${s.autoPrune==="off"?"OMP read-supersede and useless-result pruning disabled for this session.":"Native cache-aware pruning left on."}`,"info");
      }
      if (cmd === "meterstyle" || cmd === "meterstyle status") return notifyUI(ctx,`Freehand meter style: ${s.meterStyle??"percent"}. freehand selects the FreeHand-style meter; percent keeps the compact percent format.`,"info");
      if (cmd === "meterstyle freehand" || cmd === "meterstyle percent") {
        s.meterStyle=cmd.endsWith("freehand")?"freehand":"percent";
        return notifyUI(ctx,`Freehand meter style: ${s.meterStyle}. Applies to subsequent meter lines.`,"info");
      }
      if (cmd === "edittiming" || cmd === "edittiming status") return notifyUI(ctx,`Freehand edit timing: ${s.editTiming??"immediate"}. immediate applies saved edits before the next request; cache-aware defers them to a cache-safe boundary.`,"info");
      if (cmd === "edittiming immediate" || cmd === "edittiming cache-aware") {
        s.editTiming=cmd.endsWith("cache-aware")?"cache-aware":"immediate";
        return notifyUI(ctx,`Freehand edit timing: ${s.editTiming}. Applies to subsequent requests.`,"info");
      }
      if (cmd === "prompt") return notifyUI(ctx,JSON.stringify(rt(s).descriptive??s.promptReport??{mode:s.skillMode,promptMode:s.promptMode,status:"not-prepared-yet"},null,2),"info");
      if (cmd === "prompt context on" || cmd === "prompt context off") {
        s.promptProjectContext=cmd.endsWith("on");
        return notifyUI(ctx,`Descriptive prompt project/user context: ${s.promptProjectContext?"kept":"omitted"}. Applies at next user prompt.`,"info");
      }
      if (cmd === "prompt raw" || cmd === "prompt freehand" || cmd === "prompt minimal" || cmd === "prompt normal" || cmd === "prompt descriptive") {
        s.promptMode=cmd.slice(7) as PromptMode;
        s.promptReport=undefined;
        await syncNative(s,ctx);
        return notifyUI(ctx,`Freehand prompt: ${s.promptMode}. Applies at next user prompt; project and runtime metadata retained. Freehand and raw relax recognized stock tactics only. An explicitly launched native-minimal template takes precedence; restart without that template to return to stock.`,"info");
      }

      if (cmd === "reset") {
        const edits=readEdits(ctx.sessionManager.getBranch());
        if(s.transcriptBusy)return notifyUI(ctx,"A context edit operation is in progress.","warning");
        if(s.transcript)discardTranscript(s);
        if(edits.size)await pi.appendEntry(BATCH_ENTRY,{edits:[...edits.keys()].map(id=>({id,replacement:null} satisfies Edit))});
        s.editedIds=undefined;
        return notifyUI(ctx,`Cleared ${edits.size} branch edits.`,"info");
      }
      notifyUI(ctx,"Usage: /freehand agents [main|all|names] | status | off | context | hybrid | tools | tools native | tools hybrid | tools bash | tools custom <names> | dynamic status | dynamic allow <names> | dynamic off | telemetry auto | telemetry manual | telemetry adaptive | skills full | skills catalog | reminders native/off | ttsr native/off | intentTracing native/off | bashOutput native/raw | autoPrune native/off | meterStyle freehand/percent | editTiming immediate/cache-aware | prompt raw | prompt freehand | prompt minimal | prompt normal | prompt | effort off | effort <ceiling> | memory | memory native | memory lean | profile save | profile save model | profile apply | profile status | profile forget | pulse | discovery | resources | resources tree | compaction | interventions | breakdown | edits status | edits pause | edits resume | assistant status | assistant on | assistant off | reset","warning");
  }
  pi.registerCommand("freehand",{description:commandDescription,async handler(args,ctx){
    const s=get(ctx);
    try{await handleCommand(args,ctx);}catch(e){notifyUI(ctx,`Freehand command failed: ${String(e)}`,"warning");}
    finally{if(s){refreshStatus(ctx,s);await refreshPulse(ctx,s);}}
  }});
}

// ---- index.ts ----
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
// OMP maps static `@oh-my-pi/*` imports in a loaded extension to its own live
// modules; a dynamic import() from plugin code is not mapped. Keep every host
// import here so core and its tests stay free of the host package.
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { findScopedSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { getPluginSettings, PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
  cfgCompactionDropUseless,
  cfgCompactionIdleEnabled,
  cfgCompactionModelThresholds,
  cfgCompactionModelThresholdsEnabled,
  cfgCompactionSupersedeReads,
  cfgCompactionThresholdPercent,
  cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
  cfgProvidersCacheWarmingStrategy,
  cfgSkillful,
  cfgSystemPromptTemplates,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import {
  cfgTodoMidRunNudges,
  cfgTodoReminders,
  cfgToolsIntentTracing,
  cfgToolsOutputMaxColumns,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { cfgTtsrEnabled } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { cfgShellMinimizerEnabled } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
// Structural handles verified against OMP 19.4.10; the host's generic handle
// types do not unify with the adapter's minimal structural view.
const handles = {
  findScopedSettings,
  compactionThresholdPercent: cfgCompactionThresholdPercent,
  compactionIdleEnabled: cfgCompactionIdleEnabled,
  compactionThresholdTokens: cfgCompactionThresholdTokens,
  compactionModelThresholdsEnabled: cfgCompactionModelThresholdsEnabled,
  compactionModelThresholds: cfgCompactionModelThresholds,
  compactionSupersedeReads: cfgCompactionSupersedeReads,
  compactionDropUseless: cfgCompactionDropUseless,
  ttsrEnabled: cfgTtsrEnabled,
  intentTracing: cfgToolsIntentTracing,
  outputMaxColumns: cfgToolsOutputMaxColumns,
  shellMinimizerEnabled: cfgShellMinimizerEnabled,
  todoMidRunNudges: cfgTodoMidRunNudges,
  cacheWarmingStrategy: cfgProvidersCacheWarmingStrategy,
  skillful: cfgSkillful,
  todoReminders: cfgTodoReminders,
  systemPromptTemplates: cfgSystemPromptTemplates,
  resolveLocalRoot,
} as unknown as HostHandles;
const host = { getAgentDir, lookup, findScopedSettings, getPluginSettings, PluginManager } as unknown as FreehandHost;

export default function plugin(pi: ExtensionAPI) {
  return freehand(pi, { nativeSettings: true, host, nativeAdapter: () => createNativeAdapter({ loadHost: async () => handles }) });
}
