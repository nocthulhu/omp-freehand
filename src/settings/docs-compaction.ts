// Compaction and reminder docs.
import { inherit } from "./docs-shared.ts";
export const compactionDocs = {
  compaction: {
    label: "Compaction",
    help: "When OMP summarizes old history to free context. Freehand changes OMP's compaction settings for the session only; manual /compact and overflow recovery always work.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "OMP's compaction settings",
        detail: "OMP's own compaction settings, unchanged.",
      },
      "last-resort": {
        name: "Last resort",
        description: "Compact only near full",
        detail:
          "Sets compaction.thresholdPercent to Last-resort reserve (default 95%), turns off idle compaction and per-model thresholds, and pins cache warming to keepalive so a long tool call cannot trigger compaction.",
      },
      freehand: {
        name: "FreeHand",
        description: "Compact at window minus 16,384 tokens",
        detail:
          "Sets compaction.thresholdTokens to the model's context window minus 16,384 (983,616 for a 1,000,000-token window), recalculated when you switch models; like Last resort, it also turns off idle compaction and per-model thresholds and pins cache warming to keepalive. Falls back to Last resort if the window is unknown.",
      },
    },
  },
  compactionReserve: {
    label: "Last-resort reserve",
    help: "Context percent at which Last resort compaction triggers, 50-99. Also used when FreeHand compaction cannot read the window.",
  },
  reminders: {
    label: "Todo reminders",
    help: "OMP's todo reminders and mid-run nudges, which add messages telling the model to update or finish its todo list. Separate from Progress updates and Context reminders, which have their own settings.",
    choices: {
      inherit: inherit("Native"),
      native: {
        name: "Native",
        description: "As OMP is configured",
        detail:
          "Leaves both settings as OMP has them. Progress updates and Context reminders keep their own settings either way.",
      },
      off: {
        name: "Off",
        description: "No reminders or nudges",
        detail:
          "Sets todo.reminders=false and todo.midRunNudges=off for the session. This does not turn Progress updates or Context reminders off; change those settings separately.",
      },
    },
  },
  progressUpdates: {
    label: "Progress updates",
    help: "Passive progress nudges for the main interactive session only, never for headless sessions or subagents. When the assistant goes silent during a run, a brief reminder is attached to the next model request after its tools; it never starts a new inference on its own. Separate from Todo reminders, telemetry pulses and Policy cues.",
    choices: {
      inherit: inherit("Off"),
      on: {
        name: "On",
        description: "Remind the model to report progress while silent",
        detail:
          "Triggered when either the silent-response count or the silent-seconds threshold is reached (with at least one silent reply); the max-reminders setting is only a cap, not a trigger. The next model request after tool calls carries a brief prompt asking for a useful progress note in your language: findings so far or the current blocker, without internal reasoning, filler, or stopping early. Visible nonblank assistant text resets silence and the reminder count within the same run; thinking and tool output alone do not.",
      },
      off: {
        name: "Off",
        description: "No progress nudges",
        detail:
          "No progress reminders are added. The assistant replies exactly as it otherwise would; Todo reminders, telemetry and Policy cues keep their own settings.",
      },
    },
  },
  progressSilentTurns: {
    label: "Silent responses",
    help: "Consecutive silent assistant responses that can trigger a progress reminder, 1-128 in steps of 1 (default 5). A response counts as silent when it has no visible nonblank text; thinking and tool calls or results do not reset the count. Only used while Progress updates is On.",
  },
  progressSilentSeconds: {
    label: "Silent seconds",
    help: "Elapsed seconds of silence that can trigger a progress reminder, 1-600 in steps of 1 (default 60). At least one silent response is also required, and the clock re-arms after each reminder. Either threshold alone (this, or Silent responses) can trigger. Only used while Progress updates is On.",
  },
  progressMaxReminders: {
    label: "Max progress reminders",
    help: "Most consecutive progress reminders in one run, 1-10 in steps of 1 (default 3). This is a cap, not a trigger: each reminder re-arms the silent-response and silent-seconds thresholds, and visible nonblank assistant text resets the count within the same run. Only used while Progress updates is On.",
  },
  contextReminders: {
    label: "Context reminders",
    help: "Optional model-facing reminders about context pressure for whichever agent (main session or subagent) has them enabled by its resolved preset. They ride on the next model request after tool calls, never start a new inference, and are never sent while context edits are paused or when a telemetry, Policy cue or cleanup hint already covers the same batch. Separate from Todo reminders and from telemetry pulses.",
    choices: {
      inherit: inherit("Off"),
      off: {
        name: "Off",
        description: "No context reminders",
        detail:
          "No context reminders are added, even when the window fills or repeated cleanup would help. Todo reminders, telemetry pulses and Policy cues are unaffected.",
      },
      adaptive: {
        name: "Adaptive",
        description: "Remind only when cleanup pays",
        detail:
          "A reminder is added only when at least 8k stale tokens (or 2% of the window, if larger) can be removed and the cleanup pays for its cache rebuild: the cache is cold (5 minutes by default, or 1 hour when OMP cache keepalive, long retention, or idle warming is active), pressure is at the telemetry threshold, or the rebuild repays within the expected remaining requests (10–100, counted since the last compaction). It fires again when the reason changes, the removable amount doubles or pressure climbs into a higher ten-point band, and after Adaptive reminder repeat tool rounds while cleanup still pays. When the model's prices are known, the reminder states the measured cost. Best when you want a prompt to trim context only as trimming becomes worthwhile, not on a fixed schedule.",
      },
      periodic: {
        name: "Periodic",
        description: "Remind every few tool rounds",
        detail:
          "A reminder is added every Context reminder interval completed assistant tool rounds (rounds, not individual tools), whether or not pressure has built up. Best for long runs where you want regular housekeeping prompts; choose Off or Adaptive if fixed prompts would feel like noise.",
      },
    },
  },
  contextReminderRepeat: {
    label: "Adaptive reminder repeat",
    help: "Completed assistant tool rounds before an Adaptive context reminder repeats while cleanup still pays, 0-128 in steps of 1 (default 0; presets set their own). A round is one assistant tool-using response, however many tools it called. A pulse that already recommends cleanup restarts the count. 0 disables repeats; the first reminder, a changed reason, a doubled amount and a higher pressure band still fire. Only used while Context reminders is Adaptive.",
  },
  contextReminderInterval: {
    label: "Context reminder interval",
    help: "Completed assistant tool rounds between Periodic context reminders, 1-128 in steps of 1 (default 16). A round is one assistant tool-using response, however many tools it called. Only used while Context reminders is Periodic.",
  },
} as const;
