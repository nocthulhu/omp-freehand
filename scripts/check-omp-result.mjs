#!/usr/bin/env node
// External completion check. Runs one validator directly (argv after --, no shell) under the
// fixed bound and classification of the OMP session_stop gate, prints one JSON receipt on
// stdout, and prints a sanitized diagnostic on stderr when the check did not pass.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMPLETION_CHECK_TIMEOUT_MS, commandFromArgv, runCompletionCommand } from '../src/completion-check.ts';

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 1000;
const USAGE = [
  'Usage: node scripts/check-omp-result.mjs -- <command> [args...]',
  '',
  `Runs <command> with [args...] directly, with no shell, bounded to ${COMPLETION_CHECK_TIMEOUT_MS / 1000} s. On Windows the command must be a native executable, not a .cmd/.bat shim.`,
  'Prints one JSON receipt on stdout. Exit status: 0 passed, 1 failed, 124 timed out,',
  '126 unsupported or not executable, 127 not found, 2 usage error.',
].join('\n');

// Same contract as OMP's pi.exec: resolves { stdout, stderr, code, killed, signal, pid } for exits,
// timeouts and aborts, and rejects only when the process cannot start (error.code, such as ENOENT).
export function execLikeOmp(command, args, { cwd, signal, timeout } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ stdout: '', stderr: '', code: -1, killed: true, signal: null, pid: null });
      return;
    }
    let stopped = false;
    let deadline;
    let grace;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill('SIGKILL');
      // A grandchild that inherited stdout must not hold the call open past the bound.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, KILL_GRACE_MS);
    };
    // Checked before the exit code: on Windows a killed child reports exit code 1 with no signal.
    const child = execFile(command, args, { cwd, windowsHide: true, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
      clearTimeout(deadline);
      clearTimeout(grace);
      signal?.removeEventListener('abort', stop);
      const pid = child.pid ?? null;
      if (!error) return resolve({ stdout, stderr, code: 0, killed: false, signal: null, pid });
      if (stopped) return resolve({ stdout, stderr, code: -1, killed: true, signal: error.signal ?? 'SIGKILL', pid });
      if (typeof error.code === 'string') return reject(Object.assign(new Error(error.message), { code: error.code }));
      if (typeof error.code === 'number') return resolve({ stdout, stderr, code: error.code, killed: false, signal: null, pid });
      return resolve({ stdout, stderr, code: -1, killed: false, signal: error.signal ?? null, pid });
    });
    if (timeout > 0) deadline = setTimeout(stop, timeout);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) return { help: true };
  if (argv[0] !== '--') return { error: 'Put -- before the command. No options are accepted; the bound is fixed.' };
  if (argv.length < 2) return { error: 'Missing command after --.' };
  try {
    return { command: commandFromArgv(argv.slice(1)) };
  } catch (error) {
    return { error: error.message };
  }
}

function exitCodeFor(outcome) {
  switch (outcome.status) {
    case 'passed': return 0;
    case 'failed': return 1;
    case 'timeout': return 124;
    case 'error': return outcome.errorCode === 'ENOENT' ? 127 : 126;
    case 'aborted': return 130;
    default: return 126;
  }
}

export async function runCompletionCli(argv, io = {}) {
  const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));
  const fail = io.error ?? ((line) => process.stderr.write(`${line}\n`));
  const parsed = parseArgs(argv);
  if (parsed.help) {
    log(USAGE);
    return 0;
  }
  if (parsed.error) {
    fail(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { command } = parsed;
  const outcome = await runCompletionCommand(command, execLikeOmp, { cwd: process.cwd() });
  log(JSON.stringify({
    status: outcome.status,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    pid: outcome.pid,
    errorCode: outcome.errorCode,
    durationMs: outcome.durationMs,
    command: command.command,
    args: command.args,
  }));
  if (outcome.status !== 'passed' && outcome.diagnostic) fail(`${outcome.status}: ${outcome.diagnostic}`);
  return exitCodeFor(outcome);
}

export function entryPointMatches(argvPath, moduleUrl) {
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (process.argv[1] && entryPointMatches(process.argv[1], import.meta.url)) {
  process.exitCode = await runCompletionCli(process.argv.slice(2));
}
