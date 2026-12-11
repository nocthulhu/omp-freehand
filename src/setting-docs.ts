// User-facing documentation for every plugin setting: the settings form, the
// fallback picker, and the manifest descriptions (`omp plugin config list`)
// are all generated from this table. `description` is the short option label;
// `detail` says exactly what the choice changes.
export type ChoiceDoc = {readonly name:string;readonly description:string;readonly detail:string;readonly practical?:string};
export type SettingDoc = {readonly label:string;readonly help:string;readonly choices?:Readonly<Record<string,ChoiceDoc>>};

const inherit = (fallback:string):ChoiceDoc => ({
  name:"Inherit",
  description:"Use the preset or saved profile",
  detail:`Use the value from the active preset or your saved Freehand profile; with neither, ${fallback}.`,
});

export const SETTING_DOCS = {
  preset:{
    label:"Preset",
    help:"The global Preset is built-in only and is the fallback for targets that nothing else assigns. Order: session preset, exact model config, exact role config (Model beats Role, and they never merge), Models rules, Agents rules, then this Preset. A rule or session preset wins for the fields it defines, and global explicit fields fill the rest and beat this Preset. An exact model or role config replaces the global fields. Explicit toolProfile=off still wins. Presets never grant reasoning-effort, assistant-editing or extra-tool permissions. Reminder defaults: Progress updates On for Pure Freehand, Freehand + Basic Tools, Freehand + OMP Tools, Balanced and Guided, and Off for Unchained, Raw, Autonomous, Headless / Automation, Lite / Small Model, Subagent Worker, Native, Inherit, Off and Full OMP. Context reminders are Adaptive (cost-gated: they fire only when cleanup pays for itself) for Pure Freehand, Freehand + Basic Tools, Freehand + OMP Tools, Raw, Headless / Automation, Balanced, Guided and Native, Periodic for Autonomous (every 16 tool rounds by default) and Lite / Small Model (every 8 tool rounds, for its smaller window), and Off for every other preset.",
    choices:{
      inherit:{name:"Inherit",description:"Unassigned: OMP's own rules, changed only by a saved profile or setting",detail:"A target that nothing assigns (no exact model or role config, no Models or Agents rule, and no global preset) inherits OMP's own rules untouched, which is stock OMP. Only a saved profile or the settings you save explicitly change it."},
      unchained:{name:"Unchained",description:"Shell only, nothing steering the model: no skills, full transcript, no reminders",detail:"Shell only, nothing steering the model (no skills, full transcript, no reminders). Pure Freehand plus skillMode=off (OMP's skillful=false, so no skill list in the prompt), transcriptScope=full (the transcript file may also shorten and move your and the model's text) and autoPrune=off (no automatic removal of stale tool output). The rest is Pure Freehand: toolProfile=bash, promptMode=descriptive, memoryMode=lean, meter telemetry with meterStyle=freehand, cues off, contextAccess=file, compaction=freehand, reminders, ttsr and intentTracing off, bashOutput=raw, editTiming=immediate.",practical:"The most hands-off Freehand setting. The model works in a bare harness with Bash, a short runtime description and a meter line on each tool result, with no skill list and no workflow rules in the prompt. OMP no longer prunes old tool output on its own, so the model's transcript edits and compaction do all the tidying, and the model may also shorten your messages there. Watch the meter on long runs and review what it trims, because this setting trusts the model with more of the history."},
      freehand:{name:"Pure Freehand",description:"Descriptive prompt with shell, subagents and wait; the model keeps its own context",detail:"Freehand's descriptive prompt with shell, subagents and wait; the model keeps its own context. toolProfile=bash: Bash for file and shell work, with OMP-native task, wait, yield and checkpoint/rewind kept when OMP enabled them. promptMode=descriptive: a ~200-word runtime description with no workflow rules. skillMode=catalog. memoryMode=lean. contextAccess=file: the transcript file only, no freehand_context tool. transcriptScope=safe. telemetry=meter with meterStyle=freehand, a meter line on tool results every Pulse interval turns. cues off. compaction=freehand. reminders, ttsr and intentTracing off. bashOutput=raw. autoPrune native. editTiming=immediate. contextReminders=adaptive: cost-gated cleanup reminders that fire only when trimming stale output pays for itself.",practical:"It feels like working in a terminal with a careful collaborator. The model reads, searches and edits through Bash, and the short prompt leaves more of the window for your work. Every tool result carries a quiet meter line with the turn number and the context size, so the window stays in view. When it nears the limit, OMP compacts just before it would overflow. Old tool results can be trimmed in the transcript file, while your messages and the model's own text stay exactly as written."},
      "freehand-core":{name:"Freehand + Basic Tools",description:"Freehand plus OMP's read, grep and write",detail:"Freehand plus OMP's read, grep and write. toolProfile=hybrid: only bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context. contextAccess=both: the freehand_context tool and the transcript file. memoryMode=lean: OMP memory tools removed. Otherwise as Pure Freehand: promptMode=descriptive, skillMode=catalog, meter telemetry with meterStyle=freehand, cues off, transcriptScope=safe, compaction=freehand, reminders, ttsr and intentTracing off, bashOutput=raw, autoPrune native, editTiming=immediate, contextReminders=adaptive (cost-gated cleanup reminders).",practical:"The model gets a small, familiar toolbox. Read, grep and write sit beside Bash, so simple file work rarely needs improvised shell commands. It can trim its own context with freehand_context and also edit the transcript file, so there are two ways to make changes. OMP memory tools stay off, which keeps the tool list lean, while the meter and near-limit compaction work as in Pure Freehand."},
      "freehand-omp":{name:"Freehand + OMP Tools",description:"Freehand prompt over all OMP tools; cleanup only when it repays the cache rebuild",detail:"Freehand prompt over all OMP tools; context cleanup only when it repays the cache rebuild. toolProfile=native: every OMP tool plus freehand_context. contextAccess=both. memoryMode=native. compaction=native, reminders=native, ttsr=native, intentTracing=native and bashOutput=native, so OMP's own settings apply. Freehand's descriptive prompt, skillMode=catalog, transcriptScope=safe, meter telemetry with meterStyle=freehand, cues off, contextReminders=adaptive (cost-gated cleanup reminders quoting the cleanup cost and payback) and autoPrune=native stay in place. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back the cache rebuild within 10 requests.",practical:"This is OMP with Freehand's eyes. Every native tool stays, and so do OMP's own compaction, todo reminders, stream rules, intent labels and shell output handling. The prompt is Freehand's short descriptive runtime description, and a meter line rides on tool results so the window stays in view. The model can trim context both ways, with freehand_context and the transcript file, while OMP does the heavy lifting when the window fills. Edits wait while the prompt cache is warm unless they pay for themselves, and the cleanup reminder stays silent until dropping stale output saves more than the cache rebuild would cost."},
      raw:{name:"Raw",description:"Raw prompt, OMP tools, last-resort compaction, no cues, cost-gated cleanup reminders",detail:"Raw prompt, OMP tools, last-resort compaction, no cues. toolProfile=native: every OMP tool plus freehand_context. promptMode=raw: the Freehand prompt with more stock policy lines shortened (experimental). skillMode=catalog. memoryMode=native. telemetry=auto: a pulse every Pulse interval (8) turns, as plain numbers because cues are off. cues=off. reminders=off: todo.reminders=false and todo.midRunNudges=off. compaction=last-resort: thresholdPercent set to the Last-resort reserve (95% by default), with idle compaction and per-model thresholds off and cache warming pinned to keepalive. contextReminders=adaptive: cost-gated cleanup reminders that stay silent unless removing stale output pays for its cache rebuild; last-resort compaction lets the window grow long, so the nudge matters here without adding fixed prompts.",practical:"Choose Raw when you want the model to receive the least instruction. Several stock policy lines are shortened, the guidance paragraph and todo reminders are off, and compaction waits until the window is nearly full. A cleanup reminder still arrives when trimming stale output clearly pays for itself, so the long window does not fill with reclaimable output in silence. Pulses report plain numbers every few turns. Raw is experimental, so check that the model still follows your project rules on tasks that leaned on the stock wording."},
      autonomous:{name:"Autonomous",description:"OMP tools with the Freehand prompt and adaptive telemetry, for long unattended work",detail:"OMP tools with the Freehand prompt and telemetry, for long unattended work with a person checking in. toolProfile=native: every OMP tool plus freehand_context. promptMode=freehand: recognized stock workflow rules (exploration, delegation, verification, delivery) replaced with short neutral versions, project rules kept. skillMode=catalog. memoryMode=native. telemetry=adaptive: a pulse only when context passes the Pressure threshold (60% by default), stale output would pay to remove, or the cache went cold after a model switch. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back within 10 requests. progressUpdates=off: nobody watches live. contextReminders=periodic: a cleanup reminder every Context reminder interval (16) completed tool rounds, so a long run tidies before the window fills. Other settings stay at OMP defaults: cues on, compaction native, reminders native.",practical:"The model is asked to decide and act on its own judgement rather than follow a checklist. The stock workflow rules become short neutral ones, and skills appear as a compact list. It keeps every OMP tool. Pulses stay quiet until pressure, reclaimable output or a cold cache makes one worth sending, and a cleanup reminder arrives every few rounds whether or not pressure has built up, so the window is tended while you are away. Edits wait while the cache is warm unless they pay for themselves. A good default when you want the model to drive."},
      headless:{name:"Headless / Automation",description:"Non-interactive runs (CI, scripts): no UI telemetry, cost-gated context reminders",detail:"Non-interactive runs (CI, scripts): no UI telemetry, cost-gated context reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=freehand: short neutral workflow rules, project rules kept. skillMode=catalog. memoryMode=native. autoTelemetry=false (manual telemetry: no pulse or meter line unless requested). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native, so OMP compaction is the safety net when the window fills. editTiming=cache-aware: while the cache is warm, an edit is held unless it pays back the cache rebuild. progressUpdates=off: nobody is watching, so no progress nudges. contextReminders=adaptive: cost-gated cleanup reminders that fire only when trimming pays for itself. reminders, ttsr, intentTracing, bashOutput and autoPrune stay native.",practical:"For print-mode, RPC and CI runs nobody watches live. There are no progress nudges and no periodic pulses, but a cleanup reminder still appears when dropping stale output clearly saves more than it costs, and OMP compaction catches anything that fills the window anyway."},
      lite:{name:"Lite / Small Model",description:"Small or cheap models: minimal prompt, core tools, no skills",detail:"Small or cheap models: minimal prompt, core tools, no skills. toolProfile=hybrid: only bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context. promptMode=minimal: one stock tactics paragraph replaced. skillMode=off: no skill list in the prompt. memoryMode=lean: OMP memory tools removed. autoTelemetry=false (manual telemetry). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native: OMP compaction handles context. reminders=native and ttsr=native stay on. editTiming=immediate: context edits apply at the next request, so relief reaches a small window at once. progressUpdates=off. contextReminders=periodic with contextReminderInterval=8: a cleanup reminder every 8 completed tool rounds, sooner than the default 16 because a small window fills in fewer rounds and a small model may not notice pressure on its own.",practical:"The smallest working surface for a small or local model: few tool schemas, no skill list, a near-minimal prompt and no memory tools. Nobody nags it about progress, and no pulses are added unless you ask, but every 8 tool rounds it is reminded to consider trimming stale output and its edits then apply at once. That prompt earns its place in a small window, which can fill before a cost-gated reminder would fire; OMP compaction still takes over when the window fills."},
      worker:{name:"Subagent Worker",description:"Subagents: minimal prompt, OMP tools, quiet",detail:"Subagents: minimal prompt, OMP tools, quiet. toolProfile=native: every OMP tool plus freehand_context, so OMP keeps its own tool selection. promptMode=minimal: one stock tactics paragraph replaced. skillMode=catalog. memoryMode=lean: no memory tools. autoTelemetry=false (manual telemetry). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native. progressUpdates=off and contextReminders=off: no nudges in a delegated run. Context reminders are sent only in the main session, so this contextReminders setting matters only when Worker is the main session preset. reminders, ttsr, intentTracing, bashOutput and autoPrune stay native.",practical:"Point task and scout agents at Worker in an Agents rule (for example main,task=worker,scout=worker) and they keep OMP's full tool selection with a short prompt, no memory tools and no progress or cleanup nudges — they just do the delegated work and report back."},
      balanced:{name:"Balanced",description:"Everyday interactive default: minimal prompt, telemetry, progress and context reminders",detail:"Everyday interactive default: minimal prompt, telemetry, progress and context reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=minimal: one stock tactics paragraph replaced. skillMode=catalog. memoryMode=native. telemetry=auto: a [FH pulse] line every Pulse interval (8) turns. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back the cache rebuild within 10 requests. progressUpdates=on and contextReminders=adaptive. Other settings stay at OMP defaults.",practical:"Balanced is the everyday choice. The prompt is almost stock, so the model still sounds like OMP, and the skill list is compact. Every few turns a small pulse shows the context size and cache share. Context edits are gentle: while the cache is warm, an edit that costs more than it saves waits until the cache cools or the edit pays for itself, so a small trim never forces a large cache rebuild."},
      guided:{name:"Guided OMP",description:"OMP's normal prompt plus Freehand cues, progress updates and reminders",detail:"OMP's normal prompt plus Freehand cues, progress updates and reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=normal (stock prompt). skillMode=full. memoryMode=native. contextAccess=tool: freehand_context only, no transcript file. cues=on: a guidance paragraph each request. telemetry=adaptive: a pulse only when context passes the Pressure threshold (60% by default), when large tool outputs accumulate, or when the cache goes cold after a model switch. progressUpdates=on and contextReminders=adaptive.",practical:"It looks and feels like stock OMP: the prompt, the full skill list and every tool stay as they are. What changes is that freehand_context is available to trim old results, and a short guidance paragraph explains how to use it. Pulses stay quiet until something matters, such as a full window, a build-up of large tool outputs or a cold cache after a model switch. A good starting point when you want OMP's guidance with a safety net."},
      native:{name:"Native",description:"OMP's normal prompt; Freehand tools available, widget telemetry, cost-gated cleanup reminders",detail:"OMP's normal prompt; Freehand tools available, widget telemetry only, plus cost-gated cleanup reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=normal (stock prompt). skillMode=full (OMP's skill section). memoryMode=native. telemetry=ui: pulse numbers show in a local widget for you and the model sees nothing; /freehand pulse or freehand_context action=pulse still puts numbers in front of the model on request. progressUpdates=off. contextReminders=adaptive: a cost-gated cleanup reminder that fires only when removing stale output pays for its cache rebuild, so the context tool is pointed out only when using it saves more than it costs. editTiming=immediate (the default). Other settings stay at OMP defaults: cues on, contextAccess=tool, compaction native.",practical:"It feels like stock OMP. The prompt, skills and tools are what you would normally see, and the context tool is there when you want to trim or inspect the window. You can watch the context numbers in the widget without spending model context on pulses. The model hears about trimming only when removing stale output would pay for its cache rebuild, and you can type /freehand pulse to see the numbers any time. It is the gentlest way to try Freehand without changing the prompt."},
      stock:{name:"Full OMP",description:"OMP untouched",detail:"OMP untouched. Freehand does nothing in the session: no freehand_context tool, no prompt changes, no meter or pulses, and no OMP setting overrides. The same as running without the plugin.",practical:"Nothing Freehand adds runs in this session: no context tool, no meter, no prompt edits and no setting overrides. Pick it for an agent or model that must behave exactly like stock OMP, such as a reviewer that should see the untouched prompt and tools."},
      off:{name:"Off",description:"Loaded but inactive this session",detail:"Freehand stays loaded but inactive: native tools, stock prompt, no overrides. Unlike Full OMP, /freehand commands in the session still work, so you can switch it back on."},
    },
  },
  targetConfigs:{label:"Model and role config storage",help:"Exact OMP model and role configurations stored by Freehand. Model configs take precedence over role configs; unassigned targets inherit OMP rules."},
  customPresets:{
    label:"Custom presets",
    help:"Define named variants with name=base+setting:value;other=base+setting:value, e.g. name=freehand+compaction:native;other=freehand-core+meterStyle:percent. Bases are active built-ins, not Full OMP or Off; overrides are concrete setting values, not routing or discovery settings, and never grant permissions. Select names in Agents or Models, or with /freehand preset. Manage presets can delete saved entries individually. Type none here to clear the list when nothing refers to it.",
  },
  agents:{
    label:"Agents",
    help:"Which agents Freehand runs in, comma-separated: main (your session), all (every subagent except advisor unless explicitly named), or subagent names such as task, scout, reviewer. Agents not listed run stock OMP. Add =preset to give an agent its own built-in or customPresets name, e.g. main=freehand,task=freehand-core,scout=stock; a subagent without its own preset uses all=…, then the global Preset. /freehand agents overrides this until OMP restarts.",
  },
  models:{
    label:"Models",
    help:"Presets by model, comma-separated pattern=preset, e.g. @default=balanced,@task=freehand-core,*opus-5.5*=freehand. A pattern matches the whole provider/model or model id alone, case-insensitive; * matches anything. Or use native OMP role selectors, including @default, @task, @smol, @slow and @plan (and any other valid @role name), to match the model assigned to that role, not how the session was selected. The first matching rule wins over the agent preset and may use a customPresets name, but never brings in an agent that Agents leaves out. Switching models re-applies rules at the next prompt. Type none in the settings form to remove all model rules.",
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
    help:"Whether recognized project and user context stays in the system prompt, across prompt styles. This does not control the harness style or skill list.",
    choices:{
      "true":{name:"Keep",description:"Keep project and user context",detail:"Your project and user context stay in the prompt, as in the stock prompt (after the runtime description in Descriptive style)."},
      "false":{name:"Omit",description:"Leave project and user context out",detail:"Omits recognized AGENTS.md, project rules, workstation information, memory context and user instruction sections. Other parts of the prompt still follow their own settings."},
    },
  },
  toolProfile:{
    label:"Tool access",
    help:"Which of the tools OMP enabled the model may use. Freehand only removes tools; it never adds one OMP did not enable. Memory visibility is separate. Built-in profiles keep context_notes, new_context, read and grep when OMP has enabled all four and notes-backed context windows are on. Custom tool lists remain explicit. Explicit extra-tool grants (/freehand dynamic) are separate.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"All OMP tools plus freehand_context",detail:"Every tool OMP enabled, except memory tools if set to Lean. Includes freehand_context when Context access includes the tool."},
      hybrid:{name:"Hybrid",description:"Core tools plus freehand_context",detail:"Only bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context. Memory tools follow Memory tools."},
      bash:{name:"Bash",description:"Bash for file and shell work",detail:"Keeps bash and OMP-native task, wait, yield, and the checkpoint/rewind pair when OMP enabled them. Notes-backed context and memory tools follow their own settings. Includes freehand_context when Context access includes the tool."},
      off:{name:"Off",description:"Older saved value; use Preset → Off",detail:"Kept so older saved settings still load: it turns Freehand off for the session like Preset → Off. The editor no longer offers it, because a tool setting should not switch off other settings."},
    },
  },
  memoryMode:{
    label:"Memory tools",
    help:"Whether OMP's memory tools (recall, retain, reflect, memory_edit, learn, manage_skill) stay, in every Tool access setting. Stored memories and OMP's memory settings are unchanged.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"Keep memory tools",detail:"Built-in tool profiles keep the memory tools OMP enabled. With a custom profile, only the memory tools selected in its tool list are kept."},
      lean:{name:"Lean",description:"Drop memory tools",detail:"Removes the memory tools from the model's tool list, whatever Tool access is."},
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
    help:"What resource information Freehand shows the model or you. Pulses report context size, recorded cost, cache share and reclaimable tool output; numbers OMP has not reported are shown as unknown, never zero. Adaptive telemetry pulses are separate from Adaptive context reminders, which prompt the model to consider trimming its context.",
    choices:{
      inherit:inherit("Manual"),
      manual:{name:"Manual",description:"Only on request",detail:"Adds nothing to the model's context; use /freehand pulse or freehand_context action=pulse."},
      auto:{name:"Auto",description:"Pulse every few turns",detail:"Adds a short [FH pulse] line to the model's context every Pulse interval turns."},
      adaptive:{name:"Adaptive",description:"Pulse only when it matters",detail:"Adds a pulse only when context passes Pressure threshold, removing stale tool output would pay for its cache rebuild, or the cache went cold after a model switch."},
      ui:{name:"UI only",description:"Widget for you, nothing for the model",detail:"Shows the pulse in a local widget; the model sees nothing."},
      meter:{name:"Meter",description:"Neutral meter line, no advice",detail:"Attaches a neutral meter line (no advice) to tool results every Pulse interval turns, as in the FreeHand paper; a final reply's line arrives with your next prompt. Format: Meter style."},
    },
  },
  telemetryInterval:{
    label:"Pulse interval",
    help:"Completed turns between Auto pulses, UI updates or Meter lines, 1–128. Manual and Adaptive are not interval-based. If unset, a meter shows every turn and pulses every 8 turns.",
  },
  meterStyle:{
    label:"Meter style",
    help:"The format of Freehand's resource lines: the meter line and the first line of every pulse (automatic, adaptive or on request). Both show the same numbers.",
    choices:{
      inherit:inherit("Percent"),
      freehand:{name:"Freehand",description:"FreeHand's status line",detail:"[harness] turn 12 | context 84,000 / 1,000,000 tokens | total in 1,000,000 (cached 710,000) out 44,120 | $0.84 | 6.2 min elapsed. Turns count up from 1 across the session; context is the last request's input. Pulses start with the same line."},
      percent:{name:"Percent",description:"Compact line with context percent",detail:"[meter] turn 12 | ctx 84k/1M (8.4%) | tok … cached …% | $0.84 | elapsed. Pulses keep their compact [FH pulse] ctx~… line."},
    },
  },
  cues:{
    label:"Policy cues",
    help:"Whether Freehand adds its own guidance. Tools and data stay available either way. These cues are separate from Context reminders: when a cue or pulse already covers a request, the same batch is not sent a second context reminder.",
    choices:{
      inherit:inherit("On"),
      on:{name:"On",description:"Add Freehand guidance",detail:"Appends a short paragraph to the system prompt each request: the freehand_context actions, or with Context access Transcript file, how the transcript file can be edited. Pulses include suggestions (which results look reclaimable)."},
      off:{name:"Off",description:"Data only",detail:"No guidance paragraph; automatic pulses become plain meter lines with numbers only, and adaptive pulses still report numbers when triggered."},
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
    help:"When the model's context edits reach the model, whether made with freehand_context or in the transcript file. An edit changes history from that point on, so the provider's prompt cache is rebuilt from there.",
    choices:{
      inherit:inherit("Immediate"),
      immediate:{name:"Immediate",description:"Apply at the next request",detail:"Every edit applies at the next request, as in FreeHand."},
      "cache-aware":{name:"Cache-aware",description:"Hold edits that cost more than they save",detail:"While the cache is warm (same model, last request under 5 minutes ago), an edit is held unless it touches only the last ~8k tokens or its removed tokens repay the cache rebuild within the expected remaining requests: at least 10, and about as many as the session has already made. The rebuild uses the model's cache-write and cache-read prices when known. Held edits apply once the cache goes cold or they pay off."},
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
    help:"OMP's todo reminders and mid-run nudges, which add messages telling the model to update or finish its todo list. Separate from Progress updates and Context reminders, which have their own settings.",
    choices:{
      inherit:inherit("Native"),
      native:{name:"Native",description:"As OMP is configured",detail:"Leaves both settings as OMP has them. Progress updates and Context reminders keep their own settings either way."},
      off:{name:"Off",description:"No reminders or nudges",detail:"Sets todo.reminders=false and todo.midRunNudges=off for the session. This does not turn Progress updates or Context reminders off; change those settings separately."},
    },
  },
  progressUpdates:{
    label:"Progress updates",
    help:"Passive progress nudges for the main interactive session only, never for headless sessions or subagents. When the assistant goes silent during a run, a brief reminder is attached to the next model request after its tools; it never starts a new inference on its own. Separate from Todo reminders, telemetry pulses and Policy cues.",
    choices:{
      inherit:inherit("Off"),
      on:{name:"On",description:"Remind the model to report progress while silent",detail:"Triggered when either the silent-response count or the silent-seconds threshold is reached (with at least one silent reply); the max-reminders setting is only a cap, not a trigger. The next model request after tool calls carries a brief prompt asking for a useful progress note in your language: findings so far or the current blocker, without internal reasoning, filler, or stopping early. Visible nonblank assistant text resets silence and the reminder count within the same run; thinking and tool output alone do not."},
      off:{name:"Off",description:"No progress nudges",detail:"No progress reminders are added. The assistant replies exactly as it otherwise would; Todo reminders, telemetry and Policy cues keep their own settings."},
    },
  },
  progressSilentTurns:{
    label:"Silent responses",
    help:"Consecutive silent assistant responses that can trigger a progress reminder, 1-128 in steps of 1 (default 5). A response counts as silent when it has no visible nonblank text; thinking and tool calls or results do not reset the count. Only used while Progress updates is On.",
  },
  progressSilentSeconds:{
    label:"Silent seconds",
    help:"Elapsed seconds of silence that can trigger a progress reminder, 1-600 in steps of 1 (default 60). At least one silent response is also required, and the clock re-arms after each reminder. Either threshold alone (this, or Silent responses) can trigger. Only used while Progress updates is On.",
  },
  progressMaxReminders:{
    label:"Max progress reminders",
    help:"Most consecutive progress reminders in one run, 1-10 in steps of 1 (default 3). This is a cap, not a trigger: each reminder re-arms the silent-response and silent-seconds thresholds, and visible nonblank assistant text resets the count within the same run. Only used while Progress updates is On.",
  },
  contextReminders:{
    label:"Context reminders",
    help:"Optional model-facing reminders about context pressure, for the active main session only. They ride on the next model request after tool calls, never start a new inference, and are never sent while context edits are paused or when a telemetry, Policy cue or cleanup hint already covers the same batch. Separate from Todo reminders and from telemetry pulses.",
    choices:{
      inherit:inherit("Off"),
      off:{name:"Off",description:"No context reminders",detail:"No context reminders are added, even when the window fills or repeated cleanup would help. Todo reminders, telemetry pulses and Policy cues are unaffected."},
      adaptive:{name:"Adaptive",description:"Remind only when cleanup pays",detail:"A reminder is added only when at least 8k stale tokens (or 2% of the window, if larger) can be removed and the cleanup pays for its cache rebuild: the cache is cold, pressure is at the telemetry threshold, or the rebuild repays within the expected remaining requests (at least 10, and about as many as the session has already made). When the model's prices are known, the reminder states the measured cost. Best when you want a prompt to trim context only as trimming becomes worthwhile, not on a fixed schedule."},
      periodic:{name:"Periodic",description:"Remind every few tool rounds",detail:"A reminder is added every Context reminder interval completed assistant tool rounds (rounds, not individual tools), whether or not pressure has built up. Best for long runs where you want regular housekeeping prompts; choose Off or Adaptive if fixed prompts would feel like noise."},
    },
  },
  contextReminderInterval:{
    label:"Context reminder interval",
    help:"Completed assistant tool rounds between Periodic context reminders, 1-128 in steps of 1 (default 16). A round is one assistant tool-using response, however many tools it called. Only used while Context reminders is Periodic.",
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
      "true":{name:"On",description:"Show FH status",detail:"Shows FH: with the active session preset (prompt style when inherited), any effort ceiling, and paused when context edits are paused."},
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
  return `${doc.help} ${Object.entries(doc.choices).map(([value,choice])=>[`${value}: ${choice.detail}`,choice.practical?`In practice: ${choice.practical}`:""].filter(Boolean).join(" ")).join(" ")}`;
}
