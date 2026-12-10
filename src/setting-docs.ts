// User-facing documentation for every plugin setting: the settings form, the
// fallback picker, and the manifest descriptions (`omp plugin config list`)
// are all generated from this table. `description` is the short option label;
// `detail` says exactly what the choice changes.
type ChoiceDoc = {readonly name:string;readonly description:string;readonly detail:string};
export type SettingDoc = {readonly label:string;readonly help:string;readonly choices?:Readonly<Record<string,ChoiceDoc>>};

const inherit = (fallback:string):ChoiceDoc => ({
  name:"Inherit",
  description:"Use the preset or saved profile",
  detail:`Use the value from the active preset or your saved Freehand profile; with neither, ${fallback}.`,
});

export const SETTING_DOCS = {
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

export type DocumentedSetting = keyof typeof SETTING_DOCS;
// Help plus every choice's detail, as one plain-text paragraph.
export function settingHelp(key:DocumentedSetting):string {
  const doc:SettingDoc=SETTING_DOCS[key];
  if(!doc.choices)return doc.help;
  return `${doc.help} ${Object.values(doc.choices).map(choice=>`${choice.name}: ${choice.detail}`).join(" ")}`;
}
// The manifest description: help plus every value and what it changes.
export function schemaDescription(key:DocumentedSetting):string {
  const doc:SettingDoc=SETTING_DOCS[key];
  if(!doc.choices)return doc.help;
  return `${doc.help} ${Object.entries(doc.choices).map(([value,choice])=>`${value}: ${choice.detail}`).join(" ")}`;
}
