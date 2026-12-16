// Completion check for one OMP session. The user enables a validator for the current
// session only. When the main agent stops, the validator runs once as argv with no shell,
// under a fixed bound. A failed check gets one native continuation per user request, with
// generic text. Only this gate's own in-flight allowance makes the following stop re-run the
// validator exactly once to report pass or failure; it never starts a second continuation.
// A stop_hook_active flag from another hook is ignored. The validator's output stays with the
// local user, sanitized. No model call, no retry loop, no decision:"block".
// scripts/check-omp-result.mjs uses the same runner and classification.

// OMP runs session_stop handlers under a 30 s budget, so the check must finish inside it.
export const COMPLETION_CHECK_TIMEOUT_MS = 20_000;

export const COMPLETION_CONTINUATION_TEXT =
  "A completion check configured by the user did not pass for the request you just finished. Its output is withheld from you. Re-verify the result yourself, fix any real problem, then finish again. Do not claim it passed unless you verified it.";

const ARGV_HINT = 'Use a JSON array of strings, for example ["npm","test"]. The command runs directly, with no shell.';
const MAX_TEXT_CHARS = 8192;
const MAX_ARGV = 64;
const MAX_ARG_CHARS = 4096;
const NO_OUTPUT = "(no output)";
const DIAGNOSTIC_LINES = 12;
const DIAGNOSTIC_CHARS = 1200;
const DIAGNOSTIC_SCAN_CHARS = 16384;
const ANSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL_CHARACTER = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export interface CompletionCommand {
  command: string;
  args: string[];
}

// OMP's pi.exec(command, args, options). timeout is in milliseconds, and a value <= 0 disables it.
// signal aborts the child. The promise resolves for exits, timeouts and aborts (killed: true for
// the last two) and rejects only when the process cannot start.
export interface CompletionExecOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeout?: number;
}

export interface CompletionExecResult {
  stdout?: string;
  stderr?: string;
  code: number;
  killed?: boolean;
  signal?: string | null;
  pid?: number | null;
}

export type CompletionExec = (
  command: string,
  args: string[],
  options: CompletionExecOptions,
) => Promise<CompletionExecResult>;

export type CompletionNoticeLevel = "info" | "warning" | "error";

export interface CompletionContext {
  readonly cwd?: string;
  readonly agent?: { readonly kind?: string };
  readonly sessionManager?: { getSessionId(): unknown };
  readonly ui?: { notify(message: string, level: CompletionNoticeLevel): void };
}

export interface SessionStopEvent {
  readonly messages?: readonly unknown[];
  readonly last_assistant_message?: { readonly stopReason?: unknown } | null;
  readonly stop_hook_active?: boolean;
  readonly signal?: AbortSignal;
}

export interface StopContinuation {
  continue: true;
  additionalContext: string;
}

export type CheckStatus = "passed" | "failed" | "timeout" | "aborted" | "error" | "unsupported";

export interface CheckOutcome {
  status: CheckStatus;
  exitCode: number | null;
  signal: string | null;
  pid: number | null;
  errorCode: string | null;
  durationMs: number;
  diagnostic: string;
}

export interface CompletionCheck {
  get(ctx: CompletionContext): CompletionCommand | null;
  set(ctx: CompletionContext, command: CompletionCommand | null): void;
  clear(ctx: CompletionContext): void;
  // Shutdown/reset. With a ctx, forget only that session; without one, forget every session.
  reset(ctx?: CompletionContext): void;
  onStop(
    event: SessionStopEvent,
    ctx: CompletionContext,
    exec: CompletionExec | undefined,
  ): Promise<StopContinuation | undefined>;
}

type Notice = (level: CompletionNoticeLevel, message: string) => void;

// User input: an explicit JSON array of strings, command first. Nothing is split on spaces,
// nothing is quoted or expanded, and no shell ever sees it.
export function parseCompletionCommand(text: string): CompletionCommand {
  if (typeof text !== "string" || text.length > MAX_TEXT_CHARS) throw new Error(ARGV_HINT);
  const trimmed = text.trim();
  if (!trimmed.startsWith("[")) throw new Error(ARGV_HINT);
  let argv: unknown;
  try {
    argv = JSON.parse(trimmed);
  } catch {
    throw new Error(ARGV_HINT);
  }
  if (!Array.isArray(argv)) throw new Error(ARGV_HINT);
  try {
    return commandFromArgv(argv);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} ${ARGV_HINT}`);
  }
}

// argv[0] is the command and the rest are its arguments. Shared by user input, set() and the CLI.
export function commandFromArgv(argv: readonly unknown[]): CompletionCommand {
  if (argv.length === 0 || argv.length > MAX_ARGV)
    throw new Error(`Give the command and at most ${MAX_ARGV - 1} arguments.`);
  for (const entry of argv) {
    if (typeof entry !== "string" || entry.length > MAX_ARG_CHARS || entry.includes("\u0000")) {
      throw new Error(`Each entry must be a string of at most ${MAX_ARG_CHARS} characters with no NUL.`);
    }
  }
  const [command, ...args] = argv as string[];
  if (command.length === 0 || command.trim() !== command) {
    throw new Error("The command must be non-empty, with no leading or trailing spaces.");
  }
  return { command, args };
}

interface ContinuationState {
  request: string;
  awaitingRecheck: boolean;
}

interface SessionGate {
  command: CompletionCommand;
  // The request whose one continuation was returned. awaitingRecheck is true until the stop
  // that follows that continuation has been checked exactly once.
  continuation?: ContinuationState;
  // A stop event had stop_hook_active set by a hook this gate does not own. Remember its
  // request so a later independent request is still checked normally.
  unrelatedActive?: string;
  // Requests whose one continuation was already returned and whose allowance was later
  // superseded by a newer request. A late stop for one of them must not earn a second
  // continuation, and must not disturb the newer request's recheck state.
  spent?: Set<string>;
}

// One instance per host. All state is keyed by the native session id. With no id nothing is
// stored, and nothing runs.
export function createCompletionCheck(): CompletionCheck {
  const gates = new Map<string, SessionGate>();
  const running = new Map<string, object>(); // session -> the in-flight run's identity

  return {
    get(ctx) {
      const id = sessionIdOf(ctx);
      const found = id === undefined ? undefined : gates.get(id);
      return found === undefined ? null : { command: found.command.command, args: [...found.command.args] };
    },
    set(ctx, command) {
      const id = sessionIdOf(ctx);
      if (command === null) {
        if (id !== undefined) {
          gates.delete(id);
          running.delete(id);
        }
        return;
      }
      if (id === undefined)
        throw new Error("Completion check needs this session's native OMP id, and this host does not provide one.");
      const next = commandFromRecord(command);
      gates.set(id, { command: next });
    },
    clear(ctx) {
      const id = sessionIdOf(ctx);
      if (id === undefined) return;
      gates.delete(id);
      running.delete(id);
    },
    reset(ctx) {
      if (ctx === undefined) {
        gates.clear();
        running.clear();
        return;
      }
      const id = sessionIdOf(ctx);
      if (id === undefined) return;
      gates.delete(id);
      running.delete(id);
    },
    async onStop(event, ctx, exec) {
      const id = sessionIdOf(ctx);
      if (id === undefined) return undefined;
      const gate = gates.get(id);
      if (gate === undefined) return undefined; // disabled is the default
      const notice: Notice = (level, message) => ctx.ui?.notify?.(message, level);
      const kind = ctx.agent?.kind;
      if (typeof kind !== "string")
        return unsupported(notice, "the host does not report whether this session is a subagent");
      if (kind !== "main") return undefined; // subagents never run the gate
      const last = event?.last_assistant_message;
      if (!last || last.stopReason === "error" || last.stopReason === "aborted") return undefined; // provider result failed or was aborted
      const signal = event?.signal;
      if (typeof signal?.aborted !== "boolean" || typeof signal.addEventListener !== "function") {
        return unsupported(notice, "the stop event carries no abort signal");
      }
      if (signal.aborted) return undefined;
      if (typeof exec !== "function") return unsupported(notice, "the host exposes no exec API");
      if (running.has(id)) return undefined;

      const request = requestKeyOf(event.messages);
      // A late stop for a request that already used its one continuation must not run again
      // or disturb the current request's recheck state.
      if (request !== undefined && gate.spent?.has(request)) return undefined;
      const own = gate.continuation;
      let recheck = false;
      if (own !== undefined) {
        if (request !== undefined && request !== own.request) {
          // A different user message makes this an independent request; the old allowance ends.
          // OMP's own continuation is a custom message, so it never changes this key.
          (gate.spent ??= new Set<string>()).add(own.request);
          gate.continuation = undefined;
          gate.unrelatedActive = undefined;
        } else if (own.awaitingRecheck) {
          recheck = true; // this stop follows our one continuation
        } else {
          return undefined; // our continuation was already rechecked; never loop
        }
      } else if (event?.stop_hook_active === true) {
        // Another stop hook already continued this run. Ignore it unless the request is
        // provably newer than the one that hook continued.
        if (request === undefined) return undefined;
        if (gate.unrelatedActive === undefined) {
          gate.unrelatedActive = request;
          return undefined;
        }
        if (gate.unrelatedActive === request) return undefined;
      }
      gate.unrelatedActive = undefined;

      const token = {};
      running.set(id, token);
      let result: CheckOutcome;
      try {
        result = await runCompletionCommand(gate.command, exec, { cwd: ctx.cwd, signal });
      } finally {
        if (running.get(id) === token) running.delete(id);
      }
      // A clear/set/reset while the child was running owns the next state.
      if (gates.get(id) !== gate) return undefined;

      if (recheck) {
        if (own === undefined) return undefined;
        gate.continuation = { request: own.request, awaitingRecheck: false };
        switch (result.status) {
          case "passed":
            notice("info", "Completion check passed.");
            return undefined;
          case "failed":
            notice(
              "error",
              `Completion check failed after re-verification${exitLabel(result)}. No further continuation will be requested.\n${result.diagnostic}`,
            );
            return undefined;
          case "timeout":
            notice(
              "error",
              `Completion check did not finish after re-verification. ${result.diagnostic} It did not pass, and no further continuation will be requested.`,
            );
            return undefined;
          case "error":
            notice("error", `Completion check could not run after re-verification. ${result.diagnostic}`);
            return undefined;
          case "unsupported":
            return unsupported(notice, result.diagnostic);
          default:
            return undefined; // aborted: the recheck was stopped, so there is nothing to report
        }
      }

      switch (result.status) {
        case "passed":
          gate.continuation = undefined;
          notice("info", "Completion check passed.");
          return undefined;
        case "failed":
          if (request === undefined) {
            gate.continuation = undefined;
            notice(
              "error",
              `Completion check failed${exitLabel(result)}. The request could not be identified, so the agent was not asked to fix it.\n${result.diagnostic}`,
            );
            return undefined;
          }
          gate.continuation = { request, awaitingRecheck: true };
          notice(
            "warning",
            `Completion check failed${exitLabel(result)}. The agent gets one re-verification pass for this request.\n${result.diagnostic}`,
          );
          return { continue: true, additionalContext: COMPLETION_CONTINUATION_TEXT };
        case "timeout":
          gate.continuation = undefined;
          notice(
            "error",
            `Completion check did not finish. ${result.diagnostic} It did not pass, and the agent was not asked to fix it.`,
          );
          return undefined;
        case "error":
          gate.continuation = undefined;
          notice("error", `Completion check could not run. ${result.diagnostic}`);
          return undefined;
        case "unsupported":
          gate.continuation = undefined;
          return unsupported(notice, result.diagnostic);
        default:
          gate.continuation = undefined;
          return undefined; // aborted: the run was stopped, so there is nothing to report
      }
    },
  };
}

// Runs one command through exec and classifies the native result. A validator outcome never
// throws; only a process that cannot start is reported as an error outcome.
export async function runCompletionCommand(
  command: CompletionCommand,
  exec: CompletionExec,
  options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CheckOutcome> {
  const timeoutMs = boundedTimeout(options.timeoutMs);
  const signal = options.signal;
  const started = Date.now();
  if (signal?.aborted) return outcome("aborted", 0);
  let raw: unknown;
  try {
    raw = await exec(command.command, [...command.args], { cwd: options.cwd, signal, timeout: timeoutMs });
  } catch (error) {
    const durationMs = Date.now() - started;
    return signal?.aborted ? outcome("aborted", durationMs) : startFailure(error, command.command, durationMs);
  }
  return classifyExecResult(raw, { aborted: signal?.aborted === true, timeoutMs, durationMs: Date.now() - started });
}

// Local diagnostics only. Terminal sequences and control or bidi characters are removed, and only
// the last lines and characters are kept. The model never receives this text.
export function sanitizeDiagnostic(text: string, maxLines = DIAGNOSTIC_LINES, maxChars = DIAGNOSTIC_CHARS): string {
  let scanned = text.length > DIAGNOSTIC_SCAN_CHARS ? text.slice(-DIAGNOSTIC_SCAN_CHARS) : text;
  let truncated = scanned.length !== text.length;
  if (truncated) {
    const firstBreak = scanned.indexOf("\n");
    if (firstBreak >= 0) scanned = scanned.slice(firstBreak + 1);
  }
  const lines = scanned
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_SEQUENCE, "")
    .replace(CONTROL_CHARACTER, "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > maxLines) {
    lines.splice(0, lines.length - maxLines);
    truncated = true;
  }
  let body = lines.join("\n");
  if (body.length > maxChars) {
    body = body.slice(-maxChars);
    truncated = true;
  }
  if (body.trim() === "") return NO_OUTPUT;
  return truncated ? `...\n${body}` : body;
}

// A caller may ask for a shorter bound. A larger one is clamped to the fixed bound. A missing or
// non-positive value uses the fixed bound, because pi.exec treats a non-positive timeout as none.
function boundedTimeout(requested: number | undefined): number {
  return requested !== undefined && Number.isFinite(requested) && requested > 0
    ? Math.min(requested, COMPLETION_CHECK_TIMEOUT_MS)
    : COMPLETION_CHECK_TIMEOUT_MS;
}

function classifyExecResult(
  raw: unknown,
  run: { aborted: boolean; timeoutMs: number; durationMs: number },
): CheckOutcome {
  const result = raw as Partial<CompletionExecResult> | null | undefined;
  if (typeof result?.code !== "number") {
    return outcome("unsupported", run.durationMs, {
      diagnostic: "the host's exec returned no exit code, so it does not match the documented exec contract",
    });
  }
  if (run.aborted) return outcome("aborted", run.durationMs);
  const pid = typeof result.pid === "number" ? result.pid : null;
  const signal = typeof result.signal === "string" ? result.signal : null;
  if (result.killed === true) {
    return outcome("timeout", run.durationMs, {
      signal,
      pid,
      diagnostic: `Timed out after ${Math.round(run.timeoutMs / 100) / 10} s.`,
    });
  }
  if (result.code === 0) return outcome("passed", run.durationMs, { exitCode: 0, pid });
  return outcome("failed", run.durationMs, {
    exitCode: result.code >= 0 ? result.code : null,
    signal,
    pid,
    diagnostic: diagnosticOf(
      typeof result.stdout === "string" ? result.stdout : "",
      typeof result.stderr === "string" ? result.stderr : "",
    ),
  });
}

function startFailure(error: unknown, command: string, durationMs: number): CheckOutcome {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const errorCode = typeof code === "string" ? code : null;
  const message = error instanceof Error ? error.message : String(error);
  if (errorCode === "ENOENT") {
    return outcome("error", durationMs, {
      errorCode,
      diagnostic: `Command not found: ${sanitizeDiagnostic(command, 1, 200)}. No shell is used, so give an executable path. On Windows, npm and npx are .cmd shims that a bare name does not find.`,
    });
  }
  if (errorCode === "EINVAL") {
    return outcome("unsupported", durationMs, {
      errorCode,
      diagnostic:
        "the command cannot start without a shell. Windows .cmd and .bat files need one, and this check never uses a shell, so run the interpreter itself",
    });
  }
  return outcome("error", durationMs, { errorCode, diagnostic: sanitizeDiagnostic(message, 3, 400) });
}

function diagnosticOf(stdout: string, stderr: string): string {
  const parts = [sanitizeDiagnostic(stdout, 6, 600), sanitizeDiagnostic(stderr, 6, 600)].filter(
    (part) => part !== NO_OUTPUT,
  );
  return parts.length > 0 ? parts.join("\n") : NO_OUTPUT;
}

function outcome(
  status: CheckStatus,
  durationMs: number,
  fields: Partial<Omit<CheckOutcome, "status" | "durationMs">> = {},
): CheckOutcome {
  return { status, exitCode: null, signal: null, pid: null, errorCode: null, diagnostic: "", ...fields, durationMs };
}

function exitLabel(result: CheckOutcome): string {
  if (result.exitCode !== null) return ` (exit ${result.exitCode})`;
  return result.signal === null ? "" : ` (${result.signal})`;
}

function commandFromRecord(value: unknown): CompletionCommand {
  const record = value as { command?: unknown; args?: unknown } | null | undefined;
  if (typeof record?.command !== "string" || !Array.isArray(record.args)) {
    throw new TypeError("A completion command is { command: string, args: string[] }.");
  }
  return commandFromArgv([record.command, ...record.args]);
}

function sessionIdOf(ctx: CompletionContext | undefined): string | undefined {
  const manager = ctx?.sessionManager;
  if (typeof manager?.getSessionId !== "function") return undefined;
  const id = manager.getSessionId();
  return typeof id === "string" && id.trim() !== "" ? id : undefined;
}

// The user request is identified by the timestamp of the newest user message in the active context.
// Without one, no continuation is allowed, since the one-per-request budget could not be enforced.
function requestKeyOf(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  let userCount = 0;
  let latestTimestamp: number | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] as { role?: unknown; timestamp?: unknown } | null | undefined;
    if (message?.role !== "user") continue;
    userCount++;
    latestTimestamp =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined;
  }
  return latestTimestamp !== undefined ? `${userCount}:${latestTimestamp}` : undefined;
}

function unsupported(notice: Notice, reason: string): undefined {
  notice("error", `Completion check is not supported here: ${reason}.`);
  return undefined;
}
