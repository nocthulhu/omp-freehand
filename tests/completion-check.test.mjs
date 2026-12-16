import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPLETION_CHECK_TIMEOUT_MS,
  COMPLETION_CONTINUATION_TEXT,
  createCompletionCheck,
  parseCompletionCommand,
  runCompletionCommand,
  sanitizeDiagnostic,
} from "../src/completion-check.ts";
import { execLikeOmp, runCompletionCli } from "../scripts/check-omp-result.mjs";

const cli = fileURLToPath(new URL("../scripts/check-omp-result.mjs", import.meta.url));
const REQUEST_AT = 1_700_000_000_000;

// Runs as a real child process: writes a receipt of its pid, cwd and exact argv, prints two
// markers (one plain, one with ANSI colour), then exits with the requested code.
const RECEIPT = [
  "const fs=require('node:fs');",
  "const [file,code,...argv]=process.argv.slice(1);",
  "fs.writeFileSync(file,JSON.stringify({pid:process.pid,cwd:process.cwd(),argv}));",
  "process.stdout.write('stdout-marker '+argv.join(' ')+'\\n');",
  "process.stderr.write('\\u001b[31mstderr-marker\\u001b[0m\\n');",
  "process.exitCode=Number(code);",
].join("");

// Exits with the next code in the sequence on each run, recording how many times it ran.
const SEQUENCE = [
  "const fs=require('node:fs');",
  "const [file,...codes]=process.argv.slice(1);",
  "let n=0;",
  "try{n=Number(fs.readFileSync(file+'.count','utf8'))||0}catch{}",
  "fs.writeFileSync(file+'.count',String(n+1));",
  "process.stdout.write('sequence-marker '+n+'\\n');",
  "process.stderr.write('sequence-error '+n+'\\n');",
  "process.exitCode=Number(codes[Math.min(n,codes.length-1)]);",
].join("");

const validator = (receipt, exitCode, ...argv) => ({
  command: process.execPath,
  args: ["-e", RECEIPT, receipt, String(exitCode), ...argv],
});
const sleeper = () => ({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] });

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-completion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stopEvent({
  requestAt = REQUEST_AT,
  stopHookActive = false,
  stopReason = "stop",
  signal = new AbortController().signal,
} = {}) {
  const last = { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason, timestamp: requestAt + 1 };
  return {
    messages: [{ role: "user", content: [{ type: "text", text: "Finish the task." }], timestamp: requestAt }, last],
    last_assistant_message: last,
    turn_id: 1,
    session_id: "session-a",
    session_file: "",
    stop_hook_active: stopHookActive,
    signal,
  };
}

function context({ sessionId = "session-a", kind = "main", cwd = process.cwd(), notes = [] } = {}) {
  return {
    cwd,
    agent: { kind, id: "agent-1", name: "Main", depth: 0 },
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: (message, level) => notes.push({ message, level }) },
  };
}

function counted(exec = execLikeOmp) {
  const wrapped = (...args) => {
    wrapped.calls += 1;
    return exec(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

function sequenced(file, ...codes) {
  return { command: process.execPath, args: ["-e", SEQUENCE, file, ...codes.map(String)] };
}

function runCli(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--experimental-strip-types", cli, ...args],
      { cwd, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error ? error.code : 0, stdout, stderr });
      },
    );
  });
}

test("parseCompletionCommand takes only an explicit JSON argv array and keeps every argument literal", () => {
  const argv = ["node", "-e", 'console.log("a b")', "$(touch pwned)", "&& echo x", "*"];
  assert.deepEqual(parseCompletionCommand(`\n  ${JSON.stringify(argv)}  \n`), { command: "node", args: argv.slice(1) });
  assert.deepEqual(parseCompletionCommand('["only"]'), { command: "only", args: [] });
});

test("parseCompletionCommand rejects every shape that is not a JSON array of strings", () => {
  const rejected = [
    "npm test",
    '"npm"',
    '{"command":"npm","args":[]}',
    "[",
    "[]",
    "[1]",
    "[null]",
    '[["npm"]]',
    '["npm",2]',
    '[""]',
    '[" npm"]',
    '["npm "]',
    JSON.stringify(["npm\u0000x"]),
    JSON.stringify(Array.from({ length: 65 }, () => "x")),
    JSON.stringify(["x".repeat(4097)]),
    `["${"x".repeat(8200)}"]`,
  ];
  for (const text of rejected) {
    assert.throws(() => parseCompletionCommand(text), /Use a JSON array of strings/, text.slice(0, 40));
  }
});

test("completion commands are off by default and scoped to one native session id", () => {
  const check = createCompletionCheck();
  const a = context({ sessionId: "session-a" });
  const b = context({ sessionId: "session-b" });
  const anonymous = context({ sessionId: null });
  assert.equal(check.get(a), null);
  check.set(a, parseCompletionCommand('["node","-v"]'));
  assert.deepEqual(check.get(a), { command: "node", args: ["-v"] });
  const copy = check.get(a);
  copy.args.push("tampered");
  assert.deepEqual(check.get(a), { command: "node", args: ["-v"] });
  assert.equal(check.get(b), null);
  assert.equal(check.get(anonymous), null);
  assert.throws(() => check.set(anonymous, { command: "node", args: [] }), /native OMP id/);
  check.set(anonymous, null);
  check.clear(a);
  assert.equal(check.get(a), null);
});

test("set accepts only validated commands and keeps the previous value on error", () => {
  const check = createCompletionCheck();
  const ctx = context();
  check.set(ctx, { command: "node", args: ["-v"] });
  assert.throws(() => check.set(ctx, { command: "node", args: "x" }), TypeError);
  assert.throws(() => check.set(ctx, { command: "", args: [] }), /non-empty/);
  assert.deepEqual(check.get(ctx), { command: "node", args: ["-v"] });
});

test("a passing validator runs once as an external process and ends the stop with no continuation", async (t) => {
  const dir = temp(t);
  const receipt = path.join(dir, "receipt.json");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, validator(receipt, 0, "pass"));
  assert.equal(await check.onStop(stopEvent(), ctx, gate), undefined);
  assert.equal(gate.calls, 1);
  const seen = JSON.parse(fs.readFileSync(receipt, "utf8"));
  assert.notEqual(seen.pid, process.pid);
  assert.deepEqual(seen.argv, ["pass"]);
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(dir));
  assert.deepEqual(notes, [{ message: "Completion check passed.", level: "info" }]);
});

test("a recheck that still fails is reported once and never starts another continuation", async (t) => {
  const dir = temp(t);
  const marker = path.join(dir, "validator");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sequenced(marker, 1, 3));

  const first = await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate);
  assert.deepEqual(first, { continue: true, additionalContext: COMPLETION_CONTINUATION_TEXT });
  assert.doesNotMatch(first.additionalContext, /sequence-marker|sequence-error/);
  assert.equal(gate.calls, 1);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "warning");
  assert.match(notes[0].message, /exit 1/);
  assert.match(notes[0].message, /sequence-marker 0/);
  assert.match(notes[0].message, /sequence-error 0/);
  assert.doesNotMatch(notes[0].message, /\u001b/);

  // The stop that follows our continuation belongs to the same user request. It is checked
  // even without the host's active flag, but it can only report the result.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);
  assert.equal(notes.length, 2);
  assert.equal(notes[1].level, "error");
  assert.match(notes[1].message, /after re-verification/);
  assert.match(notes[1].message, /exit 3/);
  assert.match(notes[1].message, /No further continuation/);
  assert.match(notes[1].message, /sequence-marker 1/);
  assert.doesNotMatch(notes[1].message, /\u001b/);

  // The one recheck is spent, so later stops of this request never run the validator again.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), undefined);
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);
  assert.equal(notes.length, 2);
  assert.equal(fs.readFileSync(`${marker}.count`, "utf8"), "2");
});

test("a failed check is re-run once after its continuation and reports the pass", async (t) => {
  const dir = temp(t);
  const marker = path.join(dir, "validator");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sequenced(marker, 1, 0));

  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(gate.calls, 1);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "warning");

  // OMP sets stop_hook_active on the stop that follows a continuation. That flag alone is
  // not enough, but our own in-flight allowance makes this the one recheck.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);
  assert.deepEqual(notes[1], { message: "Completion check passed.", level: "info" });

  // Success was reported from a real second run, and it never starts another continuation.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);
  assert.equal(notes.length, 2);
  assert.equal(fs.readFileSync(`${marker}.count`, "utf8"), "2");
});

test("an active stop from an unrelated hook is ignored while a newer request still checks", async (t) => {
  const dir = temp(t);
  const marker = path.join(dir, "validator");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sequenced(marker, 0));

  // No continuation was returned by this gate, so the flag belongs to another stop hook.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 0);
  assert.deepEqual(notes, []);

  // A newer user request is independent, even while that other hook's flag is still set.
  assert.equal(await check.onStop(stopEvent({ requestAt: 20, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 1);
  assert.deepEqual(notes, [{ message: "Completion check passed.", level: "info" }]);
  assert.equal(fs.readFileSync(`${marker}.count`, "utf8"), "1");
});

test("clear, set and reset forget a continuation allowance instead of trapping it", async (t) => {
  const dir = temp(t);
  const marker = path.join(dir, "validator");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sequenced(marker, 1, 1, 0));

  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(gate.calls, 1);
  check.clear(ctx);
  check.set(ctx, sequenced(marker, 1, 1, 0));

  // The old continuation no longer entitles this gate to recheck an active stop.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 1);
  // A normal stop checks fresh and can get its own continuation.
  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(gate.calls, 2);

  // Shutdown/reset clears the command and the allowance; nothing runs or reports afterwards.
  check.reset();
  assert.equal(check.get(ctx), null);
  assert.equal(await check.onStop(stopEvent({ requestAt: 10, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);
  assert.equal(notes.length, 2);
});

test("a new user request gets its own check and its own continuation", async (t) => {
  const dir = temp(t);
  const receipt = path.join(dir, "receipt.json");
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes: [] });
  check.set(ctx, validator(receipt, 1, "fail"));
  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 20, stopHookActive: true }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(gate.calls, 2);
  check.set(ctx, validator(receipt, 0, "ok"));
  assert.equal(await check.onStop(stopEvent({ requestAt: 30 }), ctx, gate), undefined);
  assert.equal(gate.calls, 3);
});

test("a late stop for a superseded request neither reruns nor steals the newer recheck", async (t) => {
  const dir = temp(t);
  const marker = path.join(dir, "validator");
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sequenced(marker, 1, 1, 0));

  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 20 }), ctx, gate), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(gate.calls, 2);

  // The displaced request already used its one continuation. Its late stop must not run the
  // gate or consume the newer request's pending recheck.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, gate), undefined);
  assert.equal(gate.calls, 2);

  // The newer continuation still gets exactly one recheck, and then the request cannot loop.
  assert.equal(await check.onStop(stopEvent({ requestAt: 20, stopHookActive: true }), ctx, gate), undefined);
  assert.equal(gate.calls, 3);
  assert.equal(await check.onStop(stopEvent({ requestAt: 20 }), ctx, gate), undefined);
  assert.equal(gate.calls, 3);
  assert.deepEqual(
    notes.map((note) => note.level),
    ["warning", "warning", "info"],
  );
});

test("subagents and failed or aborted provider results never run the gate", async (t) => {
  const dir = temp(t);
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  check.set(context({ cwd: dir, notes }), validator(path.join(dir, "receipt.json"), 1, "x"));
  const main = context({ cwd: dir, notes });
  assert.equal(await check.onStop(stopEvent(), context({ cwd: dir, kind: "sub", notes }), gate), undefined);
  assert.equal(await check.onStop(stopEvent({ stopReason: "error" }), main, gate), undefined);
  assert.equal(await check.onStop(stopEvent({ stopReason: "aborted" }), main, gate), undefined);
  assert.equal(gate.calls, 0);
  assert.deepEqual(notes, []);
});

test("a session with no completion command, or a cleared one, runs nothing", async () => {
  const notes = [];
  const gate = counted();
  const check = createCompletionCheck();
  const ctx = context({ notes });
  assert.equal(await check.onStop(stopEvent(), ctx, gate), undefined);
  check.set(ctx, { command: process.execPath, args: ["-v"] });
  check.clear(ctx);
  assert.equal(await check.onStop(stopEvent(), ctx, gate), undefined);
  assert.equal(gate.calls, 0);
  assert.deepEqual(notes, []);
});

test("a host without an exec API, agent kind, abort signal or documented exec result is reported, not run", async () => {
  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ notes });
  check.set(ctx, { command: process.execPath, args: ["-v"] });
  const lastNote = () => notes.at(-1).message;

  assert.equal(await check.onStop(stopEvent(), ctx, undefined), undefined);
  assert.match(lastNote(), /not supported here: the host exposes no exec API/);

  const gate = counted();
  assert.equal(await check.onStop(stopEvent(), { ...ctx, agent: undefined }, gate), undefined);
  assert.match(lastNote(), /does not report whether this session is a subagent/);
  assert.equal(await check.onStop({ ...stopEvent(), signal: undefined }, ctx, gate), undefined);
  assert.match(lastNote(), /no abort signal/);
  assert.equal(gate.calls, 0);

  assert.equal(await check.onStop(stopEvent(), ctx, async () => ({})), undefined);
  assert.match(lastNote(), /not supported here: the host's exec returned no exit code/);
});

test("onStop invokes exec with the event abort signal, a positive bound inside the stop budget, and the session cwd", async () => {
  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ cwd: process.cwd(), notes });
  check.set(ctx, { command: "validator", args: ["--strict"] });
  const event = stopEvent();
  let seen;
  const exec = async (command, args, options) => {
    seen = { command, args, options };
    return { stdout: "", stderr: "", code: 0, killed: false };
  };
  assert.equal(await check.onStop(event, ctx, exec), undefined);
  assert.equal(seen.command, "validator");
  assert.deepEqual(seen.args, ["--strict"]);
  assert.equal(seen.options.signal, event.signal);
  assert.equal(seen.options.cwd, ctx.cwd);
  assert.equal(seen.options.timeout, COMPLETION_CHECK_TIMEOUT_MS);
  // OMP runs session_stop handlers under a 30 s budget.
  assert.ok(COMPLETION_CHECK_TIMEOUT_MS > 0 && COMPLETION_CHECK_TIMEOUT_MS < 30_000);
});

test("a timed-out or unstartable validator never continues the model", async () => {
  const started = Date.now();
  const timedOut = await runCompletionCommand(sleeper(), execLikeOmp, { timeoutMs: 300 });
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.diagnostic, "Timed out after 0.3 s.");
  assert.ok(Date.now() - started < 8000, "the bound stopped the child");

  const missing = await runCompletionCommand(
    { command: "definitely-missing-completion-command", args: [] },
    execLikeOmp,
    {},
  );
  assert.equal(missing.status, "error");
  assert.equal(missing.errorCode, "ENOENT");
  assert.match(missing.diagnostic, /Command not found/);

  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ notes });
  check.set(ctx, { command: "definitely-missing-completion-command", args: [] });
  assert.equal(await check.onStop(stopEvent(), ctx, execLikeOmp), undefined);
  assert.equal(notes[0].level, "error");
  assert.match(notes[0].message, /could not run/);
});

test("an aborted stop neither runs, continues, nor reports a failure", async (t) => {
  const dir = temp(t);
  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ cwd: dir, notes });
  check.set(ctx, sleeper());

  const aborted = new AbortController();
  aborted.abort();
  const gate = counted();
  assert.equal(await check.onStop(stopEvent({ signal: aborted.signal }), ctx, gate), undefined);
  assert.equal(gate.calls, 0);

  const controller = new AbortController();
  const started = Date.now();
  const pending = check.onStop(stopEvent({ signal: controller.signal }), ctx, counted());
  setTimeout(() => controller.abort(), 200);
  assert.equal(await pending, undefined);
  assert.ok(Date.now() - started < 8000, "the running validator stopped with the run");
  assert.deepEqual(notes, []);
});

test("an aborted recheck reports nothing and is not retried for the same request", async () => {
  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ notes });
  check.set(ctx, { command: "validator", args: [] });
  let calls = 0;
  const exec = async (_command, _args, options) => {
    calls += 1;
    if (calls === 1) return { stdout: "not yet", stderr: "", code: 1, killed: false };
    return await new Promise((resolve) => {
      options.signal.addEventListener("abort", () => resolve({ stdout: "", stderr: "", code: -1, killed: true }), {
        once: true,
      });
    });
  };

  assert.deepEqual(await check.onStop(stopEvent({ requestAt: 10 }), ctx, exec), {
    continue: true,
    additionalContext: COMPLETION_CONTINUATION_TEXT,
  });
  assert.equal(calls, 1);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "warning");

  const controller = new AbortController();
  const pending = check.onStop(
    stopEvent({ requestAt: 10, stopHookActive: true, signal: controller.signal }),
    ctx,
    exec,
  );
  setTimeout(() => controller.abort(), 100);
  assert.equal(await pending, undefined);
  assert.equal(calls, 2);
  assert.equal(notes.length, 1); // no pass or failure was reported from an aborted run

  // The one recheck was consumed by the abort, so the request cannot loop.
  assert.equal(await check.onStop(stopEvent({ requestAt: 10 }), ctx, exec), undefined);
  assert.equal(calls, 2);
  assert.equal(notes.length, 1);
});

test("local diagnostics lose terminal control sequences and keep only the last lines", () => {
  const noisy =
    "\u001b[31mred\u001b[0m\r\n\u001b]0;title\u0007bell\u0007\n" +
    Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  const clean = sanitizeDiagnostic(noisy);
  assert.doesNotMatch(clean, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.match(clean, /^\.\.\.\n/);
  assert.match(clean, /line 39$/);
  assert.doesNotMatch(clean, /line 0\b|red|title/);
  assert.equal(clean.split("\n").length, 13);
  assert.equal(sanitizeDiagnostic("\n\n"), "(no output)");
});

test("the external CLI runs argv after -- without a shell and reports the process it started", async (t) => {
  const dir = temp(t);
  const receipt = path.join(dir, "receipt.json");
  const v = validator(receipt, 3, "two words", "$(touch pwned)");
  const run = await runCli(["--", v.command, ...v.args], dir);
  assert.equal(run.code, 1);
  const result = JSON.parse(run.stdout);
  const seen = JSON.parse(fs.readFileSync(receipt, "utf8"));
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 3);
  assert.equal(result.pid, seen.pid);
  assert.notEqual(seen.pid, process.pid);
  assert.deepEqual(seen.argv, ["two words", "$(touch pwned)"]);
  assert.equal(fs.existsSync(path.join(dir, "pwned")), false);
  assert.match(run.stderr, /failed: stdout-marker/);
  assert.match(run.stderr, /stderr-marker/);
});

test("the CLI exits 0 for a passing validator and 127 when the command does not exist", async (t) => {
  const dir = temp(t);
  const receipt = path.join(dir, "receipt.json");
  const v = validator(receipt, 0, "ok");
  const pass = await runCli(["--", v.command, ...v.args], dir);
  assert.equal(pass.code, 0);
  assert.equal(JSON.parse(pass.stdout).status, "passed");
  const missing = await runCli(["--", "definitely-missing-completion-command"], dir);
  assert.equal(missing.code, 127);
  const receiptLine = JSON.parse(missing.stdout);
  assert.equal(receiptLine.status, "error");
  assert.equal(receiptLine.errorCode, "ENOENT");
});

test("CLI usage errors exit 2 and run nothing; --help exits 0", async () => {
  const lines = [];
  const errors = [];
  const io = { log: (line) => lines.push(line), error: (line) => errors.push(line) };
  for (const argv of [[], ["npm", "test"], ["--"], ["--", ""], ["--timeout-ms", "5", "--", "node"]]) {
    assert.equal(await runCompletionCli(argv, io), 2, JSON.stringify(argv));
  }
  assert.deepEqual(lines, []);
  assert.equal(errors.length, 5);
  assert.equal(await runCompletionCli(["--help"], io), 0);
  assert.match(lines.at(-1), /Usage: node scripts\/check-omp-result\.mjs -- <command>/);
});

test("distinct user requests with identical timestamps get independent completion checks", async (t) => {
  const dir = temp(t);
  const receipt = path.join(dir, "receipt.json");
  const notes = [];
  const check = createCompletionCheck();
  const ctx = context({ sessionId: "s-same-ts", cwd: dir, notes });
  check.set(ctx, validator(receipt, 1, "still failing"));
  const sameTs = 1_700_000_000_000;
  const ev1 = stopEvent({ requestAt: sameTs });
  const stop1 = await check.onStop(ev1, ctx, execLikeOmp);
  assert.equal(stop1?.continue, true);
  // Second stop for request 1 is the recheck (does not continue again).
  const recheck1 = await check.onStop({ ...ev1, stop_hook_active: true }, ctx, execLikeOmp);
  assert.equal(recheck1, undefined);
  // A second user message with the exact same timestamp is a new request and gets its own continuation.
  const last2 = {
    role: "assistant",
    content: [{ type: "text", text: "Done 2." }],
    stopReason: "stop",
    timestamp: sameTs + 2,
  };
  const ev2 = {
    ...ev1,
    messages: [
      ...ev1.messages,
      { role: "user", content: [{ type: "text", text: "Second request." }], timestamp: sameTs },
      last2,
    ],
    last_assistant_message: last2,
  };
  const stop2 = await check.onStop(ev2, ctx, execLikeOmp);
  assert.equal(stop2?.continue, true, `expected fresh continuation for second request; notes=${JSON.stringify(notes)}`);
});
