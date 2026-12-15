// Preset, target storage, custom presets, agents, and models docs.
export const presetDocs = {
  preset: {
    label: "Preset",
    help: "A preset is a named bundle of Freehand settings. Nothing saved selects one globally: a target gets a preset only from a session preset (/freehand preset), an exact model config, an exact role config (Model beats Role, and they never merge), a Models rule or an Agents rule, in that order. A target nothing assigns runs stock OMP untouched, even with feature settings saved. A rule or session preset wins for the fields it defines, and saved feature fields fill the rest; an exact model or role config replaces the saved feature fields. Explicit toolProfile=off still wins. Presets never grant reasoning-effort, assistant-editing or extra-tool permissions. Reminder defaults: Progress updates On for Pure Freehand, Freehand + Basic Tools, Freehand + OMP Tools, Balanced and Guided, and Off for Unchained, Raw, Autonomous, Headless / Automation, Lite / Small Model, Subagent Worker, Native, Off and Full OMP. Context reminders are Adaptive (cost-gated: they fire only when cleanup pays for itself) for Pure Freehand, Freehand + Basic Tools, Freehand + OMP Tools, Raw, Headless / Automation, Balanced, Guided and Native, Periodic for Autonomous (every 16 tool rounds by default) and Lite / Small Model (every 8 tool rounds, for its smaller window), and Off for every other preset.",
    choices: {
      unchained: {
        name: "Unchained",
        description: "Shell only, nothing steering the model: no skills, full transcript, no reminders",
        detail:
          "Shell only, nothing steering the model (no skills, full transcript, no reminders). Pure Freehand plus skillMode=off (OMP's skillful=false, so no skill list in the prompt), transcriptScope=full (the transcript file may also shorten and move your and the model's text) and autoPrune=off (no automatic removal of stale tool output). Other settings include toolProfile=bash, promptMode=descriptive, memoryMode=lean, meter telemetry with meterStyle=freehand, cues off, contextAccess=file, compaction=freehand, reminders, ttsr and intentTracing off, bashOutput=raw, editTiming=immediate.",
        practical:
          "The most hands-off Freehand setting. The model works in a bare harness with Bash, a short runtime description and a meter line on each tool result, with no skill list and no workflow rules in the prompt. OMP no longer prunes old tool output on its own, so the model's transcript edits and compaction do all the tidying, and the model may also shorten your messages there. Watch the meter on long runs and review what it trims, because this setting trusts the model with more of the history.",
      },
      freehand: {
        name: "Pure Freehand",
        description: "Descriptive prompt with shell, subagents and wait; the model keeps its own context",
        detail:
          "Freehand's descriptive prompt with shell, subagents and wait; the model keeps its own context. toolProfile=bash: Bash for file and shell work, with OMP-native task, wait, yield and checkpoint/rewind kept when OMP enabled them; MCP servers' and other plugins' tools stay available, and only OMP built-ins are trimmed. promptMode=descriptive: a short runtime description. skillMode=catalog. memoryMode=lean. contextAccess=file: the transcript file only, no freehand_context tool. transcriptScope=safe. telemetry=meter with meterStyle=freehand, a meter line on tool results every Pulse interval turns. cues=on: the model is asked to trim stale tool results in the transcript file when alerted. compaction=freehand. reminders, ttsr and intentTracing off. bashOutput=raw. autoPrune native. editTiming=immediate. contextReminders=adaptive: cost-gated cleanup reminders that fire only when trimming stale output pays for itself.",
        practical:
          "It feels like working in a terminal with a careful collaborator. The model reads, searches and edits through Bash, and the short prompt leaves more of the window for your work. Every tool result carries a quiet meter line with the turn number and the context size, so the window stays in view. When it nears the limit, OMP compacts just before it would overflow. Old tool results can be trimmed in the transcript file, while your messages and the model's own text stay exactly as written.",
      },
      "freehand-core": {
        name: "Freehand + Basic Tools",
        description: "Freehand plus OMP's read, grep and write",
        detail:
          "Freehand plus OMP's read, grep and write. toolProfile=hybrid: OMP's built-in tools trimmed to bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context; MCP servers' and other plugins' tools stay available. contextAccess=both: the freehand_context tool and the transcript file. memoryMode=lean: OMP memory tools removed. Otherwise as Pure Freehand: promptMode=descriptive, skillMode=compact, mcpMode=lazy, meter telemetry with meterStyle=freehand, cues=on, transcriptScope=safe, compaction=freehand, reminders, ttsr and intentTracing off, bashOutput=raw, autoPrune native, editTiming=immediate, contextReminders=adaptive (cost-gated cleanup reminders).",
        practical:
          "The model gets a small, familiar toolbox. Read, grep and write sit beside Bash, so simple file work rarely needs improvised shell commands. It can trim its own context with freehand_context and also edit the transcript file, so there are two ways to make changes. OMP memory tools stay off, which keeps the tool list lean, while the meter and near-limit compaction work as in Pure Freehand.",
      },
      "freehand-omp": {
        name: "Freehand + OMP Tools",
        description:
          "Softened Freehand workflow prompt over all OMP tools; cleanup only when it repays the cache rebuild",
        detail:
          "Freehand workflow prompt over all OMP tools; context cleanup only when it repays the cache rebuild. toolProfile=native: every OMP tool plus freehand_context. contextAccess=both. memoryMode=native. compaction=native, reminders=native, ttsr=native, intentTracing=native and bashOutput=native, so OMP's own settings apply. promptMode=freehand: recognized stock workflow rules (exploration, delegation, verification, delivery) replaced with short neutral versions while preserving OMP native feature docs (ovnfs, proc://, cfg://, local://, eval preludes), skillMode=compact, mcpMode=lazy, transcriptScope=safe, meter telemetry with meterStyle=freehand, cues=on, contextReminders=adaptive (cost-gated cleanup reminders quoting the cleanup cost and payback) and autoPrune=native stay in place. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back the cache rebuild within the expected remaining requests (10–100).",
        practical:
          "This is OMP with Freehand's eyes. Every native tool stays, and so do OMP's own compaction, todo reminders, stream rules, intent labels and shell output handling. The prompt softens recognized stock workflow rules while keeping OMP's native feature docs intact, and a meter line rides on tool results so the window stays in view. The model can trim context both ways, with freehand_context and the transcript file, while OMP does the heavy lifting when the window fills. Edits wait while the prompt cache is warm unless they pay for themselves, and the cleanup reminder stays silent until dropping stale output saves more than the cache rebuild would cost.",
      },
      raw: {
        name: "Raw",
        description: "Raw prompt, OMP tools, last-resort compaction, no cues, cost-gated cleanup reminders",
        detail:
          "Raw prompt, OMP tools, last-resort compaction, no cues. toolProfile=native: every OMP tool plus freehand_context. promptMode=raw: the Freehand prompt with more stock policy lines shortened (experimental). skillMode=compact, mcpMode=lazy. memoryMode=native. telemetry=auto: a pulse every Pulse interval (8) turns, as plain numbers because cues are off. cues=off. compaction=last-resort: thresholdPercent set to the Last-resort reserve (95% by default), with idle compaction and per-model thresholds off and cache warming pinned to keepalive. contextReminders=adaptive: cost-gated cleanup reminders that stay silent unless removing stale output pays for its cache rebuild; last-resort compaction lets the window grow long, so the nudge matters here without adding fixed prompts.",
        practical:
          "Choose Raw when you want the model to receive the least instruction. Several stock policy lines are shortened, the guidance paragraph is off, and compaction waits until the window is nearly full. A cleanup reminder still arrives when trimming stale output clearly pays for itself, so the long window does not fill with reclaimable output in silence. Pulses report plain numbers every few turns. Raw is experimental, so check that the model still follows your project rules on tasks that leaned on the stock wording.",
      },
      autonomous: {
        name: "Autonomous",
        description: "OMP tools with the Freehand prompt and adaptive telemetry, for long unattended work",
        detail:
          "OMP tools with the Freehand prompt and telemetry, for long unattended work with a person checking in. toolProfile=native: every OMP tool plus freehand_context. promptMode=freehand: recognized stock workflow rules (exploration, delegation, verification, delivery) replaced with short neutral versions, project rules kept. skillMode=compact, mcpMode=lazy. memoryMode=native. telemetry=adaptive: a pulse only when context passes the Pressure threshold (60% by default), stale output would pay to remove, or the cache went cold after a model switch. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back within the expected remaining requests (10–100). progressUpdates=off: nobody watches live. contextReminders=periodic: a cleanup reminder every Context reminder interval (16) completed tool rounds, so a long run tidies before the window fills. Other settings stay at OMP defaults: cues on, compaction native, reminders native.",
        practical:
          "The model is asked to decide and act on its own judgement rather than follow a checklist. The stock workflow rules become short neutral ones, skills are shown in compact form, and MCP server tools stay off the active list until the model searches for them. It keeps every OMP tool. Pulses stay quiet until pressure, reclaimable output or a cold cache makes one worth sending, and a cleanup reminder arrives every few rounds whether or not pressure has built up, so the window is tended while you are away. Edits wait while the cache is warm unless they pay for themselves. A good default when you want the model to drive.",
      },
      headless: {
        name: "Headless / Automation",
        description: "Non-interactive runs (CI, scripts): no UI telemetry, cost-gated context reminders",
        detail:
          "Non-interactive runs (CI, scripts): no UI telemetry, cost-gated context reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=freehand: short neutral workflow rules, project rules kept. skillMode=compact, mcpMode=lazy. memoryMode=native. autoTelemetry=false (manual telemetry: no pulse or meter line unless requested). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native, so OMP compaction is the safety net when the window fills. editTiming=cache-aware: while the cache is warm, an edit is held unless it pays back the cache rebuild. progressUpdates=off: nobody is watching, so no progress nudges. contextReminders=adaptive: cost-gated cleanup reminders that fire only when trimming pays for itself. reminders, ttsr, intentTracing, bashOutput and autoPrune stay native.",
        practical:
          "For print-mode, RPC and CI runs nobody watches live. There are no progress nudges and no periodic pulses, but a cleanup reminder still appears when dropping stale output clearly saves more than it costs, and OMP compaction catches anything that fills the window anyway.",
      },
      lite: {
        name: "Lite / Small Model",
        description: "Small or cheap models: minimal prompt, core tools, no skills",
        detail:
          "Small or cheap models: minimal prompt, core tools, no skills. toolProfile=hybrid: OMP's built-in tools trimmed to bash, read, grep, write, task, wait, yield, out, context_notes, new_context, checkpoint and rewind, plus freehand_context; MCP servers' and other plugins' tools stay available. promptMode=minimal: one stock tactics paragraph replaced. skillMode=off: no skill list in the prompt. mcpMode=lazy: MCP server tools are held off the active list and enabled on demand. memoryMode=lean: OMP memory tools removed. autoTelemetry=false (manual telemetry). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native: OMP compaction handles context. reminders=native and ttsr=native stay on. editTiming=immediate: context edits apply at the next request, so relief reaches a small window at once. progressUpdates=off. contextReminders=periodic with contextReminderInterval=8: a cleanup reminder every 8 completed tool rounds, sooner than the default 16 because a small window fills in fewer rounds and a small model may not notice pressure on its own.",
        practical:
          "The smallest working surface for a small or local model: few tool schemas, no skill list, a near-minimal prompt and no memory tools. Nobody nags it about progress, and no pulses are added unless you ask, but every 8 tool rounds it is reminded to consider trimming stale output and its edits then apply at once. That prompt earns its place in a small window, which can fill before a cost-gated reminder would fire; OMP compaction still takes over when the window fills.",
      },
      worker: {
        name: "Subagent Worker",
        description: "Subagents: minimal prompt, OMP tools, quiet",
        detail:
          "Subagents: minimal prompt, OMP tools, quiet. toolProfile=native: every OMP tool plus freehand_context, so OMP keeps its own tool selection. promptMode=minimal: one stock tactics paragraph replaced. skillMode=compact, mcpMode=lazy. memoryMode=lean: no memory tools. autoTelemetry=false (manual telemetry). cues=off. contextAccess=tool: freehand_context only, no transcript file. compaction=native. progressUpdates=off and contextReminders=off: no nudges in a delegated run. Context reminders are sent only in the main session, so this contextReminders setting matters only when Worker is the main session preset. reminders, ttsr, intentTracing, bashOutput and autoPrune stay native.",
        practical:
          "Point task and scout agents at Worker in an Agents rule (for example main,task=worker,scout=worker) and they keep OMP's full tool selection with a short prompt, no memory tools and no progress or cleanup nudges — they just do the delegated work and report back.",
      },
      balanced: {
        name: "Balanced",
        description: "Everyday interactive default: minimal prompt, telemetry, progress and context reminders",
        detail:
          "Everyday interactive default: minimal prompt, telemetry, progress and context reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=minimal: one stock tactics paragraph replaced. skillMode=compact, mcpMode=native. memoryMode=native. telemetry=auto: a [FH pulse] line every Pulse interval (8) turns. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back the cache rebuild within the expected remaining requests (10–100). progressUpdates=on and contextReminders=adaptive. Other settings stay at OMP defaults.",
        practical:
          "Balanced is the everyday choice. The prompt is almost stock, so the model still sounds like OMP, skills are shown in compact form, and MCP tools stay fully listed. Every few turns a small pulse shows the context size and cache share. Context edits are gentle: while the cache is warm, an edit that costs more than it saves waits until the cache cools or the edit pays for itself, so a small trim never forces a large cache rebuild.",
      },
      guided: {
        name: "Guided OMP",
        description: "OMP's normal prompt plus Freehand cues, progress updates and reminders",
        detail:
          "OMP's normal prompt plus Freehand cues, progress updates and reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=normal (stock prompt). skillMode=native (OMP's own skillful setting). memoryMode=native. contextAccess=tool: freehand_context only, no transcript file. cues=on: a guidance paragraph each request. telemetry=adaptive: a pulse only when context passes the Pressure threshold (60% by default), when large tool outputs accumulate, or when the cache goes cold after a model switch. editTiming=cache-aware: while the cache is warm, an edit is held unless it touches only the last ~8k tokens or pays back the cache rebuild within the expected remaining requests (10–100). progressUpdates=on and contextReminders=adaptive.",
        practical:
          "It looks and feels like stock OMP: the prompt, the full skill list and every tool stay as they are. What changes is that freehand_context is available to trim old results, and a short guidance paragraph explains how to use it. Context edits wait while the prompt cache is warm unless they pay for themselves. Pulses stay quiet until something matters, such as a full window, a build-up of large tool outputs or a cold cache after a model switch. A good starting point when you want OMP's guidance with a safety net.",
      },
      native: {
        name: "Native",
        description: "OMP's normal prompt; Freehand tools available, widget telemetry, cost-gated cleanup reminders",
        detail:
          "OMP's normal prompt; Freehand tools available, widget telemetry only, plus cost-gated cleanup reminders. toolProfile=native: every OMP tool plus freehand_context. promptMode=normal (stock prompt). skillMode=native (OMP's own skillful setting). memoryMode=native. telemetry=ui: pulse numbers show in a local widget for you and the model sees nothing; /freehand pulse or freehand_context action=pulse still puts numbers in front of the model on request. progressUpdates=off. contextReminders=adaptive: a cost-gated cleanup reminder that fires only when removing stale output pays for its cache rebuild, so the context tool is pointed out only when using it saves more than it costs. editTiming=immediate (the default). Other settings stay at OMP defaults: cues on, contextAccess=tool, compaction native.",
        practical:
          "It feels like stock OMP. The prompt, skills and tools are what you would normally see, and the context tool is there when you want to trim or inspect the window. You can watch the context numbers in the widget without spending model context on pulses. The model hears about trimming only when removing stale output would pay for its cache rebuild, and you can type /freehand pulse to see the numbers any time. It is the gentlest way to try Freehand without changing the prompt.",
      },
      stock: {
        name: "Full OMP",
        description: "OMP untouched",
        detail:
          "OMP untouched. Freehand does nothing in the session: no freehand_context tool, no prompt changes, no meter or pulses, and no OMP setting overrides. The same as running without the plugin.",
        practical:
          "Nothing Freehand adds runs in this session: no context tool, no meter, no prompt edits and no setting overrides. Pick it for an agent or model that must behave exactly like stock OMP, such as a reviewer that should see the untouched prompt and tools.",
      },
      off: {
        name: "Off",
        description: "Loaded but inactive this session",
        detail:
          "Freehand stays loaded but inactive: native tools, stock prompt, no overrides. Unlike Full OMP, /freehand commands in the session still work, so you can switch it back on.",
      },
    },
  },
  targetConfigs: {
    label: "Model and role config storage",
    help: "Exact OMP model and role configurations stored by Freehand. Model configs take precedence over role configs; a target without one falls back to Models and Agents rules, and runs stock OMP when no rule assigns a preset.",
  },
  customPresets: {
    label: "Custom presets",
    help: "Define named variants with name=base+setting:value;other=base+setting:value, e.g. name=freehand+compaction:native;other=freehand-core+meterStyle:percent. Bases are active built-ins, not Full OMP or Off; overrides are concrete setting values, not routing or discovery settings, and never grant permissions. Select names in Agents or Models, or with /freehand preset. Manage presets can delete saved entries individually. Type none here to clear the list when nothing refers to it.",
  },
  agents: {
    label: "Agents",
    help: "Which agents Freehand runs in, comma-separated: main (your session), all (every subagent except advisor unless explicitly named), or subagent names such as task, scout, reviewer. Agents not listed run stock OMP. Add =preset to give an agent its own built-in or customPresets name, e.g. main=freehand,task=freehand-core,scout=stock; a subagent without its own preset uses all=…. An entry without a preset (such as the default main) selects none: that agent runs stock OMP unless an exact model or role config or a Models rule assigns one. /freehand agents overrides this until OMP restarts.",
  },
  models: {
    label: "Models",
    help: "Presets by model, comma-separated pattern=preset, e.g. @default=balanced,@task=freehand-core,*opus-5.5*=freehand. A pattern matches the whole provider/model or model id alone, case-insensitive; * matches anything. Or use native OMP role selectors, including @default, @task, @smol, @slow and @plan (and any other valid @role name), to match the model assigned to that role, not how the session was selected. The first matching rule wins over the agent preset and may use a customPresets name, but never brings in an agent that Agents leaves out. Switching models re-applies rules at the next prompt. Type none in the settings form to remove all model rules.",
  },
} as const;
