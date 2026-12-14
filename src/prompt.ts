import { readFileSync, lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, dirname } from "node:path";

import { TOOL } from "./common.ts";
import type { SkillRow, PromptMode, TacticsReport } from "./common.ts";
import { atomicWriteFileSync } from "./fs-utils.ts";
import {
  formatCompactSkillSummary,
  planCompactSkills,
  type CatalogSkillRow,
  type HostSkillMeta,
  type SkillFamilySummary,
} from "./skills.ts";

// Transform only registry-verified skill description rows. Preserve all other
// lines, including native skill-use instructions and project/always-apply rules.
// Accept the dedicated XML listing seen at runtime and the native Markdown template.
export type CatalogDiagnostics = {
  registrySize: number;
  xmlOpen: number;
  xmlClose: number;
  markdownAnchors: number;
  matchedRows: number;
  format: string;
  foldedCount?: number;
  visibleCount?: number;
  families?: SkillFamilySummary[];
};
export type CatalogPreparation = {
  blocks: string[];
  rows: CatalogSkillRow[];
  status: string;
  diagnostics: CatalogDiagnostics | undefined;
};
export function prepareCatalog(
  base: string[],
  hostSkills: unknown,
  toolVisible = true,
  options?: { compact?: boolean; cwd?: string },
): CatalogPreparation {
  type Hit = { index: number; row: SkillRow; prefix: string };
  const diagnostics: CatalogDiagnostics = {
    registrySize: 0,
    xmlOpen: 0,
    xmlClose: 0,
    markdownAnchors: 0,
    matchedRows: 0,
    format: "unknown",
  };
  const unchanged = (status: string, rows: SkillRow[] = []) => ({ blocks: base, rows, status, diagnostics });
  if (!Array.isArray(hostSkills)) return unchanged("host-skill-registry-unavailable");
  const norm = (v: string) => v.trim().replace(/\s+/g, " ");
  const known = new Map<string, string>();
  const metaByName = new Map<string, Partial<HostSkillMeta>>();
  for (const value of hostSkills) {
    if (!value || typeof value.name !== "string" || typeof value.description !== "string") continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(value.name)) continue;
    if (known.has(value.name) && known.get(value.name) !== norm(value.description))
      return unchanged("ambiguous-registry-entry");
    known.set(value.name, norm(value.description));
    const meta: Partial<HostSkillMeta> = {};
    if (typeof value.filePath === "string") meta.filePath = value.filePath;
    if (typeof value.baseDir === "string") meta.baseDir = value.baseDir;
    if (typeof value.source === "string") meta.source = value.source;
    if (typeof value.provider === "string") meta.provider = value.provider;
    if (typeof value.level === "string") meta.level = value.level;
    metaByName.set(value.name, meta);
  }
  diagnostics.registrySize = known.size;
  if (!known.size) return unchanged("empty-skill-registry");
  const parts = base.map((block) => block.split(/(\r?\n)/));
  const positions = (pattern: RegExp) =>
    parts.flatMap((lines, i) =>
      lines.flatMap((line, j) => (j % 2 === 0 && pattern.test(line.trim()) ? [{ i, j }] : [])),
    );
  const opens = positions(/^<skills>$/),
    closes = positions(/^<\/skills>$/);
  const anchors = positions(/^Matching skill\s*→\s*MUST read skill:\/\/ first\.$/);
  diagnostics.xmlOpen = opens.length;
  diagnostics.xmlClose = closes.length;
  diagnostics.markdownAnchors = anchors.length;
  let i: number,
    start: number,
    end: number,
    xml = false;
  if (opens.length || closes.length) {
    if (opens.length !== 1 || closes.length !== 1 || opens[0].i !== closes[0].i || opens[0].j >= closes[0].j)
      return unchanged("ambiguous-xml-skill-block");
    i = opens[0].i;
    start = opens[0].j + 2;
    end = closes[0].j;
    xml = true;
    diagnostics.format = "xml";
    // Refuse a skills block embedded in project instructions or another explicit
    // project-rule block rather than altering a quoted example in such content.
    const prefix = parts[i].slice(0, opens[0].j).join("");
    for (const tag of ["repo-rules", "project-rules", "user-instructions", "system-reminder"]) {
      if (prefix.lastIndexOf(`<${tag}>`) > prefix.lastIndexOf(`</${tag}>`))
        return unchanged("skills-block-inside-protected-section");
    }
  } else {
    if (anchors.length !== 1) return unchanged("native-skill-anchor-not-unique");
    i = anchors[0].i;
    start = anchors[0].j + 2;
    end = parts[i].length;
    diagnostics.format = "markdown";
    if (!parts[i].slice(0, start).some((line) => line.trim() === "# Skills & Rules"))
      return unchanged("native-section-not-found");
  }
  const lines = parts[i],
    hits: Hit[] = [],
    seen = new Set<string>();
  for (let j = start; j < end; j += 2) {
    const line = lines[j];
    if (!line.trim()) continue;
    const m = /^(\s*(?:[-*]\s+)?)([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
    if (!m || !known.has(m[2]) || known.get(m[2]) !== norm(m[3])) {
      // Markdown rows must form the first contiguous run after the anchor.
      // In XML leave unrelated lines intact; never remove a non-matching line.
      if (!xml) break;
      continue;
    }
    if (seen.has(m[2])) return unchanged("duplicate-skill-row");
    seen.add(m[2]);
    hits.push({ index: j, row: { name: m[2], description: m[3] }, prefix: m[1] });
  }
  diagnostics.matchedRows = hits.length;
  if (!hits.length) return unchanged("no-verifiable-skill-rows");
  const rows = hits.map((h) => h.row);
  // Without a visible search tool the prompt is the only place the model can
  // read these descriptions, so keep them byte-for-byte. Parsing and registry
  // verification above still ran, so unsafe inputs keep their refusal status;
  // `unchanged` returns the caller's array itself rather than a stripped copy.
  if (!toolVisible) return unchanged("search-tool-unavailable", rows);
  // Replace only verified single lines, not the entire enclosing block. Unknown
  // descriptions, headings and native instructions are retained byte-for-byte.
  const out = lines.slice();
  if (options?.compact) {
    const plan = planCompactSkills(rows, metaByName, { cwd: options.cwd });
    const compactRows: CatalogSkillRow[] = plan.rows;
    diagnostics.foldedCount = plan.foldedCount;
    diagnostics.visibleCount = plan.visible.size;
    diagnostics.families = plan.families;
    for (const hit of hits) {
      if (plan.visible.has(hit.row.name)) {
        out[hit.index] = `${hit.prefix}${hit.row.name}`;
      } else {
        out[hit.index] = "";
        if (hit.index + 1 < out.length && (out[hit.index + 1] === "\n" || out[hit.index + 1] === "\r\n"))
          out[hit.index + 1] = "";
      }
    }
    const first = hits[0].index;
    const newline = lines[first + 1] || "\n";
    const header =
      plan.foldedCount > 0
        ? `Skill catalog (compact): search all ${rows.length} verified skills with ${TOOL} action=skills and query=<keywords>. Read applicable skill:// entries before proceeding; native skill rules still apply.`
        : `Skill catalog: search the verified descriptions with ${TOOL} action=skills and query=<keywords>. Read applicable skill:// entries before proceeding; native skill rules still apply.`;
    if (plan.visible.has(hits[0].row.name)) {
      out[first] = `${header}${newline}${out[first]}`;
    } else {
      out[first] = `${header}${newline}`;
    }
    if (plan.foldedCount > 0) {
      const summaryText = formatCompactSkillSummary(plan.families, TOOL);
      if (summaryText) {
        const summaryPrefix = hits[0].prefix.replace(/[-*]\s+$/, "");
        const summary = `${summaryPrefix}${summaryText}`;
        const lastHit = hits[hits.length - 1];
        const lastNewline = lines[lastHit.index + 1] || "\n";
        const lastTrailing = lines[lastHit.index + 1] || "";
        if (plan.visible.has(lastHit.row.name)) {
          out[lastHit.index] = `${out[lastHit.index]}${lastNewline}${summary}`;
        } else if (lastHit.index === first) {
          out[lastHit.index] = `${out[lastHit.index]}${summary}${lastTrailing}`;
        } else {
          out[lastHit.index] = `${summary}${lastTrailing}`;
        }
      }
    }
    const prepared = out.join("");
    if (prepared.length >= base[i].length) return unchanged("catalog-not-smaller", compactRows);
    const blocks = base.slice();
    blocks[i] = prepared;
    return { blocks, rows: compactRows, status: "prepared", diagnostics };
  }
  for (const hit of hits) out[hit.index] = `${hit.prefix}${hit.row.name}`;
  const first = hits[0].index;
  const newline = lines[first + 1] || "\n";
  out[first] =
    `Skill catalog: search the verified descriptions with ${TOOL} action=skills and query=<keywords>. Read applicable skill:// entries before proceeding; native skill rules still apply.${newline}${out[first]}`;
  const prepared = out.join("");
  if (prepared.length >= base[i].length) return unchanged("catalog-not-smaller", rows);
  const blocks = base.slice();
  blocks[i] = prepared;
  return { blocks, rows, status: "prepared", diagnostics };
}

export function prepareSelectedTactics(base: string[], mode: PromptMode): { blocks: string[]; report: TacticsReport } {
  return mode === "freehand" || mode === "raw" ? prepareFreehand(base, mode) : prepareTactics(base, mode);
}

// Optional, deliberately selective prompt simplification. Only the exact native
// General section of the host prompt is replaced; never replace whole system blocks.
// Keep tool I/O, permissions, verification, delegation gates, and project rules.
function prepareTactics(base: string[], mode: PromptMode): { blocks: string[]; report: TacticsReport } {
  const unchanged = (status: string) => ({ blocks: base, report: { mode, status, sections: [], savedChars: 0 } });
  if (mode === "normal") return unchanged("native");
  const parts = base.map((b) => b.split(/(\r?\n)/));
  const positions = (line: string) =>
    parts.flatMap((p, i) => p.flatMap((v, j) => (j % 2 === 0 && v.trim() === line ? [{ i, j }] : [])));
  const policy = positions("⁂ Tool Policy"),
    general = positions("# General"),
    io = positions("# Tool I/O");
  if (policy.length !== 1 || general.length !== 1 || io.length !== 1)
    return unchanged("native-tactics-anchor-not-unique");
  const a = policy[0],
    g = general[0],
    b = io[0];
  if (a.i !== g.i || g.i !== b.i || !(a.j < g.j && g.j < b.j)) return unchanged("native-tactics-boundary-mismatch");
  const lines = parts[a.i];
  // Do not treat a template example in a project or skill as native guidance.
  const prior = base.slice(0, a.i).join("\n") + "\n" + lines.slice(0, a.j).join("");
  if (!/^You are omp's trusted coding assistant\./m.test(prior) || !/^⁂ Runtime\s*$/m.test(prior))
    return unchanged("native-prompt-signature-missing");
  for (const tag of [
    "project-context",
    "repo-rules",
    "project-rules",
    "generic-rules",
    "domain-rules",
    "skills",
    "user-instructions",
    "system-reminder",
  ]) {
    if (prior.lastIndexOf(`<${tag}>`) > prior.lastIndexOf(`</${tag}>`)) return unchanged("protected-section");
  }
  if (/<project-context(?:\s|>)/.test(prior)) return unchanged("after-project-footer");
  if (lines.slice(a.j + 2, g.j).some((v, j) => j % 2 === 0 && v.trim()))
    return unchanged("unexpected-policy-header-content");
  const body = lines
    .slice(g.j + 2, b.j)
    .filter((_v, j) => j % 2 === 0)
    .map((v) => v.trim())
    .filter(Boolean);
  const known = [
    "Every turn costs seconds: batch independent reads, searches, and edits into the fewest turns. SHOULD resolve prerequisites, parallelize independent calls. Retry empty/partial/narrow results differently.",
    "- **Direct entry.** Request names a file? Read it on turn 1. Names a symbol or command? Search for it, or run only that command. NEVER spend a turn on exploratory `ls`, `find`, `cat`, or `git log`.",
    "- **Single-pass edits.** Batch every known edit, including existing tests asserting a value or symbol you changed, into one call. NEVER confirm an edit by re-reading or grepping.",
  ];
  if (body.length !== known.length || body.some((v, i) => v !== known[i]))
    return unchanged("native-tactics-text-mismatch");
  const newline = lines[g.j + 1] || "\n";
  const text =
    "Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.";
  const original = lines.slice(g.j + 2, b.j).join("");
  const replacement = text + newline + newline;
  if (replacement.length >= original.length) return unchanged("not-smaller");
  const blocks = base.slice();
  blocks[a.i] = lines.slice(0, g.j + 2).join("") + replacement + lines.slice(b.j).join("");
  return {
    blocks,
    report: {
      mode,
      status: "prepared",
      sections: ["Tool Policy / General"],
      savedChars: original.length - replacement.length,
    },
  };
}

// Stronger, opt-in strategy reduction. Not a raw system-prompt replacement:
// native runtime metadata, custom instructions, approval and project blocks stay.
// Only recognized stock tactics in a uniquely anchored native policy block are
// replaced. Unknown lines are kept. Never rewrite rules embedded in XML/footer.
function prepareFreehandCore(
  base: string[],
  mode: "freehand" | "raw" = "freehand",
): { blocks: string[]; report: TacticsReport } {
  const unchanged = (status: string) => ({ blocks: base, report: { mode, status, sections: [], savedChars: 0 } });
  const minimal = prepareTactics(base, "minimal");
  if (minimal.report.status !== "prepared") return unchanged(minimal.report.status);
  const fallback = (status: string) => ({
    blocks: minimal.blocks,
    report: { mode, status, sections: minimal.report.sections, savedChars: minimal.report.savedChars },
  });
  const blocks = minimal.blocks.slice();
  const loc = (pattern: RegExp) =>
    blocks.flatMap((b, i) => b.split(/\r?\n/).flatMap((line, j) => (pattern.test(line.trim()) ? [{ i, j }] : [])));
  const policy = loc(/^⁂ Tool Policy$/),
    role = loc(/^You are omp's trusted coding assistant\.$/),
    runtime = loc(/^⁂ Runtime$/);
  const workflow = loc(/^⁂ Workflow$/),
    delivery = loc(/^⁂ Delivery$/),
    critical = loc(/^⁂ Critical$/);
  if ([policy, role, runtime, workflow, delivery, critical].some((a) => a.length !== 1))
    return fallback("partial-minimal-boundaries-not-unique");
  const i = policy[0].i;
  if (
    ![role, runtime, workflow, delivery, critical].every((a) => a[0].i === i) ||
    !(
      role[0].j < runtime[0].j &&
      runtime[0].j < policy[0].j &&
      policy[0].j < workflow[0].j &&
      workflow[0].j < delivery[0].j &&
      delivery[0].j < critical[0].j
    )
  )
    return fallback("partial-minimal-boundary-mismatch");
  const lines = blocks[i].split(/(\r?\n)/);
  const normal = (v: string) =>
    v
      .trim()
      .replace(/^[-*]\s+/, "")
      .replace(/\*\*/g, "");
  // Exact or tightly bounded stock-line signatures. Keep unknown lines, including
  // extension-added policy; do not strip a whole section by heading alone.
  const rules: Record<string, { match: RegExp; replacement?: string }[]> = {
    "Specialized Tools": [
      {
        match:
          /^Language server available: MUST use `[^`]+` for definitions, type definitions, implementations, references, hover; code actions for refactors\/imports\/fixes\. NEVER text-search\/edit for code intelligence\.$/,
        replacement: "Use language-server intelligence or other suitable tools when useful.",
      },
      { match: /^Unknown behavior\/location: descriptive `[^`]+` FIRST; NEVER guess `grep`\/`glob` targets\.$/ },
      { match: /^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/ },
    ],
    Exploration: [
      {
        match:
          /^NEVER open guessed files\.(?: Read `[^`]+` hits only\.)?(?: Read small files whole; ranges only for large files\. NEVER re-read content you already have\.)?$/,
        replacement: "Choose an evidence-driven exploration strategy.",
      },
      // The stock path-resolution/scan-scope restriction is intentionally retained.
    ],
    Delegation: [
      // Explicit user-request gates and other authorization text are never matched.
      { match: /^Delegation (?:is )?default\.$/ },
      { match: /^Delegation preferred\.$/ },
      {
        match:
          /^(?:Delegation (?:is )?default\. )?Once design settles, MUST fan work to `[^`]+`, except ONLY: approximately-under-30-line single-file edit; direct answer\/explanation without code changes; or user explicitly asks you to run a command\. All other multi-file changes, refactors, features, tests, investigations MUST decompose\/delegate\.$/,
        replacement: "Delegate when it improves the task, within existing delegation permissions.",
      },
      {
        match:
          /^(?:Delegation preferred\. )?Once design settles, SHOULD fan substantial work to `[^`]+`; multi-file changes, refactors, features, tests, investigations strong candidates\.(?: Judge small single-file\/interactive work\.)?$/,
        replacement: "Delegate when useful and authorized.",
      },
      { match: /^Judge small single-file\/interactive work\.$/ },
      {
        match:
          /^NEVER delegate one slice\. One subagent for one job, a slice you already have open, cleanup \(comment trims, changelog lines, formatting, sub-30-line edits\), or a direct question: do it yourself\.$/,
      },
      {
        match:
          /^NEVER babysit\. Spawn → keep working → read the auto-delivered result(?:; use `wait` only when completely blocked)?\.$/,
      },
      {
        match:
          /^Map unknown code via `[^`]+`, not reading file after file yourself\. NEVER abandon phases under scope pressure: delegate, don't shrink\.$/,
        replacement: "Choose the exploration and delegation strategy appropriate to the task.",
      },
    ],
    "Delegation gates": [
      // Preserve task scope, permissions, and context hand-off requirements.
      {
        match:
          /^Fan genuine slices (?:in one `tasks\[\]` batch|in parallel calls)\. NEVER pad, serialize independent work, or spawn then idle(?:; one read-only scout while working allowed)?\.$/,
        replacement: "Parallelize independent work when useful.",
      },
    ],
    "1. Before Editing": [
      {
        match: /^Exported symbol changes: MUST run `[^`]+` references first\.$/,
        replacement: "Check affected references and callers when changing exported symbols.",
      },
    ],
    "2. Verify": [
      {
        match:
          /^Work statically: investigate, plan, apply\. Run nothing while edits are still coming\. Only once you think you're done, verify, then stop:$/,
        replacement:
          "Choose an effective iteration and verification strategy. Verify the final behavior with checks appropriate to the change and project requirements.",
      },
      { match: /^Question or investigation: read and answer; the output is the proof; execute nothing\.$/ },
      {
        match:
          /^Change that keeps behavior \(rename, move, signature, import, typing\): the static check the project defines \(a `check`, `typecheck`, `lint`, or compile script in its manifest\) is the whole verification\. NEVER run tests for it\. None defined\? The one test file touching the edit\.$/,
      },
      {
        match:
          /^Behavior change: the command or test the request names; else the test files exercising the changed behavior\. A whole suite ONLY when nothing narrower covers the change\.$/,
      },
      {
        match:
          /^Asked to verify, optimize, or measure: the request does not widen the check\. Verify with the tests of the code in question and of its callers\. Optimize and measure on a micro-benchmark or a scaled-down input that runs in a second: quick timings between edits are the work there, so iterate on them, and run the full case once, last\. A reported slowness is the baseline; NEVER rerun the slow case to see it\.$/,
        replacement: "Use relevant tests and representative measurements when optimizing or verifying.",
      },
      { match: /^New tests ONLY on request or for edge cases\.$/ },
    ],
    Critical: [
      { match: /^NEVER narrate or weigh session limits, token budgets, or effort estimates\.$/ },
      { match: /^NEVER re-audit applied edits or run git to validate them\.$/ },
      {
        match:
          /^NEVER run checks between edits, and NEVER yield a code change unverified: after the last edit, run the cheapest checks that cover it and each edge case the request names\.$/,
        replacement:
          "Verify code changes after the final edit, including requested edge cases. Report any checks that could not run.",
      },
      {
        match:
          /^Every check and measurement runs in seconds, on the code in question alone: its tests and its callers', a micro-benchmark, a scaled-down input\. NEVER the whole suite, the full benchmark, or the full slow case when one of those answers the question\. A reported slowness is the baseline, not something to reproduce\.$/,
        replacement: "Choose checks and measurements proportional to the task.",
      },
    ],
  };
  // Raw is an experimental stock-policy reduction, NOT a replacement of the
  // runtime inventory or project prompt. Exact stock lines only, in the same
  // verified native sections as Freehand. Never delete an unknown instruction.
  const rawRules: typeof rules = {};
  if (mode === "raw") {
    const add = (section: string, text: string, replacement?: string) => {
      const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      (rawRules[section] ??= []).push({ match: new RegExp(`^${escaped}$`), replacement });
    };
    add(
      "General",
      "Choose an efficient investigation and editing strategy for the task. Resolve prerequisites, use independent calls together when useful, and adjust your approach to evidence. Follow the tool, project and verification rules below.",
      "Choose your own strategy; respect user, project, tool and authorization constraints.",
    );
    add("1. Before Editing", "Reuse existing patterns; NEVER add a second convention.", "Follow project conventions.");
    add("1. Before Editing", "Tool failed or file changed underneath? Re-read first.");
    add("1. Before Editing", "Update todos; skip trivial requests.");
    add(
      "2. Verify",
      "About to edit code without knowing the project's checks? Read its manifest's scripts alongside your first reads.",
    );
    add(
      "2. Verify",
      "Unless you see green after your last change, continue the process, NEVER yield.",
      "Verify the final change; report genuine blockers or failed checks.",
    );
    add("2. Verify", "Reported failure whose cause the code does not show? Reproduce it once before editing.");
    add(
      "2. Verify",
      "Fix the root cause wherever it lives; include every directly affected caller and existing assertion in the edit.",
      "Fix causes and affected behavior.",
    );
    add(
      "2. Verify",
      "New tests MUST catch plausible consumer-visible bugs; deterministic, isolated, full-suite-safe. NEVER test wiring, echoes, source text, incidental defaults, tautologies, bare not-throw, length-grew.",
      "Use meaningful, deterministic tests.",
    );
    add(
      "2. Verify",
      "Tests your change breaks: delete ones that pin mutable contracts, update where behavior is new, NEVER re-pin.",
      "Maintain tests for the intended behavior.",
    );
    add(
      "3. Cleanup",
      "After smoke proof: permanent fix/feature: delete throwaway scripts. Docs/changelog only when documented or user-visible behavior changed: user terms, repo's own conventions; NEVER implementation details, work logs, session narratives.",
      "Clean up temporary work and update relevant documentation.",
    );
    add(
      "Delivery",
      "Solve the real ask: no symptom fixes (suppressed errors, special-cased input), no defensive code for states that cannot occur (redundant validation, blanket retries, catch-alls).",
      "Solve the underlying problem without hiding errors.",
    );
    add(
      "Delivery",
      "Replacing or renaming existing code? Clean cutover: migrate every caller; remove obsolete code, comments, aliases, re-exports; no shims.",
      "Handle affected callers and obsolete code according to project requirements.",
    );
    add(
      "Delivery",
      'Done = every requested behavior, end to end. NEVER stubs, placeholders, mocks, no-ops, fake fallbacks, `TODO`s, "follow-up"/"MVP" deferrals, narrowed tests, or silently narrowed scope; shrink only with explicit user approval.',
      "Complete the requested scope; do not fake completion or silently narrow it.",
    );
    add(
      "Delivery",
      "Blocked only when tools can't reach the info; a failed check is not a blocker. Finish reachable work, then state what's missing and what you tried. NEVER ask for info tools can find.",
      "Finish reachable work and explain real blockers; ask only when necessary.",
    );
    add(
      "Critical",
      "NEVER yield while actionable work remains; a finished phase or todo is not a stop.",
      "Finish the requested work or explain blockers.",
    );
    add(
      "Critical",
      "Changed what a function returns or prints? Tests of its callers assert on that output without naming it. Find the callers in the sources, run their test files and its own once, and update assertions on the old output.",
      "Verify changed contracts and affected callers.",
    );
  }
  const sections = new Set(minimal.report.sections);
  const out = lines.slice();
  let section = "";
  // Only stock, balanced native wrappers are traversed. Never resume past an
  // unknown boundary. Already verified edits before that boundary stay applied.
  let boundary = "end-of-native-block",
    skippedNativeBlocks = 0,
    matchedLines = 0;
  let blockedSection: string | undefined, blockedTag: string | undefined, blockedLine: number | undefined;
  let rewrittenCriticalBlocks = 0,
    reachedCritical = false,
    blocked = false,
    rawMatchedLines = 0;
  const headingPattern = /^(?:#{1,6}\s+|⁂\s+)(.+)$/;
  const tagPattern = /^<\/?([A-Za-z][\w-]*)(?:\s[^>]*)?\s*\/?>/;
  const rewrite = (j: number) => {
    const rawMatch = rawRules[section]?.find((r) => r.match.test(normal(lines[j])));
    const match = rawMatch ?? rules[section]?.find((r) => r.match.test(normal(lines[j])));
    if (!match) return;
    if (rawMatch) rawMatchedLines++;
    if (match.replacement) {
      const indent = lines[j].match(/^\s*(?:[-*]\s+)?/)?.[0] ?? "";
      out[j] = indent + match.replacement;
    } else {
      out[j] = "";
      if (j + 1 < out.length) out[j + 1] = "";
    }
    sections.add(section);
    matchedLines++;
  };
  const stop = (reason: string, j: number, tag?: string) => {
    boundary = reason;
    blocked = true;
    blockedSection = section;
    blockedTag = tag;
    blockedLine = j / 2 + 1;
  };
  for (let j = policy[0].j * 2; j < lines.length; j += 2) {
    const line = lines[j].trim();
    if (/^(```|~~~)/.test(line)) {
      stop("code-fence", j);
      break;
    }
    const tag = tagPattern.exec(line);
    if (tag) {
      if (line === "<critical>" && (section === "Specialized Tools" || section === "Critical")) {
        // A wrapper may never cross a heading, a second tag, or a fence.
        let close = j + 2;
        for (; close < lines.length; close += 2) {
          const inner = lines[close].trim();
          if (inner === "</critical>") break;
          if (tagPattern.test(inner) || headingPattern.test(inner) || /^(```|~~~)/.test(inner)) break;
        }
        if (close < lines.length && lines[close].trim() === "</critical>") {
          const body = lines
            .slice(j + 2, close)
            .filter((_, k) => k % 2 === 0)
            .map((v) => v.trim())
            .filter(Boolean);
          if (section === "Specialized Tools") {
            // Keep native tool routing and QA guidance verbatim.
            const edit =
              body.length === 1 &&
              /^NEVER use python via `[^`]+` to issue individual edits; MUST use `[^`]+`\.$/.test(body[0]);
            const qa = body.length === 1 && /^Automated QA:/.test(body[0]) && /\breport_issue\b/.test(body[0]);
            if (edit || qa) {
              skippedNativeBlocks++;
              j = close;
              continue;
            }
          } else if (
            reachedCritical &&
            j > critical[0].j * 2 &&
            lines.slice(critical[0].j * 2 + 2, j).every((v) => !v.trim()) &&
            body.some((v) => [...rules.Critical, ...(rawRules.Critical ?? [])].some((r) => r.match.test(normal(v))))
          ) {
            // Rewrite recognized tactics only; keep wrapper and unknown lines.
            for (let k = j + 2; k < close; k += 2) rewrite(k);
            rewrittenCriticalBlocks++;
            boundary = "end-native-critical";
            break;
          }
        }
      }
      // Project/footer content, or an unfamiliar native layout: no changes
      // from here onward, including any later lookalike headings.
      if (reachedCritical && tag[1] === "project-context") {
        boundary = "project-context";
        break;
      }
      stop("protected-xml", j, tag[1]);
      break;
    }
    const heading = headingPattern.exec(line);
    if (heading) {
      if (j === critical[0].j * 2) reachedCritical = true;
      else if (reachedCritical) {
        boundary = "after-critical-heading";
        break;
      }
      section = heading[1];
      continue;
    }
    rewrite(j);
  }
  const diagnostics = {
    boundary,
    skippedNativeBlocks,
    matchedLines,
    blockedSection,
    blockedTag,
    line: blockedLine,
    rewrittenCriticalBlocks,
    ...(mode === "raw" ? { rawMatchedLines } : {}),
  };
  blocks[i] = out.join("");
  const savedChars = base.join("\n").length - blocks.join("\n").length;
  if ((sections.size <= 1 && rawMatchedLines === 0) || savedChars <= minimal.report.savedChars)
    return {
      blocks: minimal.blocks,
      report: {
        mode,
        status: blocked ? "partial-minimal-protected-boundary" : "partial-minimal-only",
        sections: minimal.report.sections,
        savedChars: minimal.report.savedChars,
        diagnostics,
      },
    };
  return {
    blocks,
    report: {
      mode,
      status:
        blocked || !reachedCritical
          ? mode === "raw"
            ? "partial-raw-protected-boundary"
            : "partial-freehand-protected-boundary"
          : mode === "raw" && rawMatchedLines === 0
            ? "partial-freehand-only"
            : "prepared",
      sections: [...sections],
      savedChars,
      diagnostics,
    },
  };
}

// The native project-prompt footer is separate from project content. Match the
// entire stock main-agent footer, immediately after the unique project wrapper.
// Never search/replace inside project rules or arbitrary extension instructions.
function prepareFreehand(
  base: string[],
  mode: "freehand" | "raw" = "freehand",
): { blocks: string[]; report: TacticsReport } {
  const result = prepareFreehandCore(base, mode);
  const d = result.report.diagnostics;
  if (result.report.status !== "prepared" || !d) return result;
  const finish = (status: string) => {
    d.projectFooter = status;
    return result;
  };
  const parts = result.blocks.map((b) => b.split(/(\r?\n)/));
  const locations = (tag: string) =>
    parts.flatMap((p, i) => p.flatMap((v, j) => (j % 2 === 0 && v.trim() === tag ? [{ i, j }] : [])));
  const opens = locations("<project-context>"),
    closes = locations("</project-context>");
  if (!opens.length && !closes.length) return finish("absent");
  if (opens.length !== 1 || closes.length !== 1 || opens[0].i !== closes[0].i || opens[0].j >= closes[0].j)
    return finish("ambiguous-project-wrapper");
  const close = closes[0];
  // Main native policy must precede project context, not a project example.
  const native = locations("⁂ Critical");
  if (native.length !== 1 || native[0].i > opens[0].i || (native[0].i === opens[0].i && native[0].j >= opens[0].j))
    return finish("unexpected-project-order");
  let i = close.i,
    j = close.j + 2;
  while (j < parts[i].length && !parts[i][j].trim()) j += 2;
  if (j >= parts[i].length) {
    i++;
    j = 0;
    if (i >= parts.length) return finish("absent");
    while (j < parts[i].length && !parts[i][j].trim()) j += 2;
  }
  const p = parts[i];
  if (p[j]?.trim() !== "<critical>") return finish("not-adjacent");
  const rows: number[] = [];
  let end = j + 2;
  for (; end < p.length; end += 2) {
    const line = p[end].trim();
    if (line === "</critical>") break;
    if (!line) continue;
    if (!/^[-*]\s+/.test(line)) return finish("unknown-footer");
    rows.push(end);
  }
  if (end >= p.length) return finish("unclosed-footer");
  const expected = [
    "Each response MUST advance the task; completion only stopping condition.",
    "MUST default to informed action; do not ask for confirmation when tools or repo context can answer.",
    "Before yielding, MUST verify every code change after your last edit: the cheapest checks that cover it, plus each edge case the request names. NEVER run checks while edits are still coming.",
    "A reply to a code change MUST name the checks you ran after your last edit, and their results. None? You are not done: run them, then reply.",
  ];
  if (rows.length !== expected.length || rows.some((r, k) => p[r].trim().replace(/^[-*]\s+/, "") !== expected[k]))
    return finish("unknown-footer");
  const prohibition = " NEVER run checks while edits are still coming.";
  p[rows[2]] = p[rows[2]].replace(prohibition, "");
  result.blocks[i] = p.join("");
  result.report.savedChars = base.join("\n").length - result.blocks.join("\n").length;
  result.report.sections.push("Project footer / Verification timing");
  d.matchedLines++;
  return finish("rewritten");
}

// Descriptive mode: a runtime-only description plus the user/project context
// the stock prompt already carries. This is additive; every existing prompt
// mode above keeps its exact verified behavior.
export type DescriptiveOptions = {
  transcriptPath: string | null;
  contextAccess: "tool" | "file" | "both";
  meter: boolean;
  projectContext: boolean;
  skills: "native" | "off" | "catalog" | "compact" | "full";
  skillBlocks?: string[];
  transcriptScope?: "safe" | "full";
  cwd?: string;
  skillMeta?: unknown;
};
export type DescriptiveReport = {
  mode: "descriptive";
  status: string;
  keptSections: string[];
  originalChars: number;
  preparedChars: number;
};

const DESCRIPTIVE_PREFIX = "You are a coding agent running in OMP.";
const DESCRIPTIVE_CONTEXT_TAGS = [
  "project-context",
  "workstation",
  "repo-rules",
  "dir-context",
  "workspace-tree",
  "workspace-roots",
  "memory-context",
  "memories",
  "user-instructions",
  "user-constraints",
  "user-rules",
  "project-rules",
  "repo-context",
  "generic-rules",
  "domain-rules",
  "system-reminder",
  "attention",
] as const;
const DESCRIPTIVE_EXTRACT_TAGS = [
  "generic-rules",
  "domain-rules",
  "project-context",
  "workstation",
  "repo-rules",
  "dir-context",
  "workspace-tree",
  "workspace-roots",
  "file",
  "memory-context",
  "memories",
  "user-instructions",
  "user-constraints",
  "user-rules",
  "project-rules",
  "repo-context",
  "system-reminder",
  "attention",
] as const;
const DESCRIPTIVE_HARNESS_STARTS: Record<string, true> = {
  "# Engineering": true,
  "### Engineering": true,
  "# Documentation": true,
  "### Documentation": true,
  "# Personality": true,
  "⁂ Runtime": true,
  "### Runtime": true,
  "# Runtime": true,
  "⁂ Tool Policy": true,
  "# Tool Policy": true,
  "# General": true,
  "# Tool I/O": true,
  "# Specialized Tools": true,
  "# Exploration": true,
  "# Separate checkouts": true,
  "# Delegation": true,
  "### Delegation": true,
  "## Delegation gates": true,
  "⁂ Workflow": true,
  "# Workflow": true,
  "### Workflow": true,
  "# 1. Before Editing": true,
  "# 2. Verify": true,
  "# 2. Hand-off": true,
  "# 3. Cleanup": true,
  "⁂ Delivery": true,
  "⁂ Critical": true,
  "# Internal URLs": true,
  "# Tool Inventory": true,
  "# Tool Commands": true,
  "⁂ Scratchpad": true,
  "# Skills & Rules": true,
};
// Only the model-facing runtime, in the spirit of FreeHand's prompt.md. No
// workflow, delegation, verification or other behavioral rules belong here.
function descriptiveText(
  transcriptPath: string | null,
  contextAccess: "tool" | "file" | "both",
  meter: boolean,
  scope: "safe" | "full" = "safe",
): string {
  const out = [
    "You are a coding agent running in OMP. One loop sends this conversation to the model, executes the tools the model calls, and appends their results in order; the next request contains that updated conversation. Nothing else chooses the approach for you, and there is no hidden planner or separate task policy beyond that loop. The tools available are whatever is active in this session, with bash as the primary shell; call them directly when useful.",
  ];
  if (contextAccess === "tool")
    out.push(
      "Tool calls run when the model emits them; each result is appended with the call that produced it, so the next request sees both the call and its result. Results remain in the conversation until they are shortened, dropped, or the framework compacts them.",
    );
  if (contextAccess !== "tool") {
    const path =
      typeof transcriptPath === "string" && transcriptPath.trim() ? transcriptPath.trim() : "the session transcript";
    const allowed =
      scope === "full"
        ? "shorten or drop tool results, omit whole tool-call groups, shorten user and assistant text, and add or move notes"
        : "shorten or drop tool results, omit whole tool-call groups, and add notes";
    out.push(
      `Your editable context is stored at ${path}. The framework writes it after every turn; its instructions field describes the format. You can ${allowed}. If the file changes, your version is what gets sent on the next request. Originals are retained and can be recovered, so edits are reversible. Invalid edits are ignored${meter ? " and reported in the meter line" : ""}. Good context management reduces overhead and removes irrelevant information so you can stay focused and do better work.`,
    );
  }
  if (contextAccess !== "file")
    out.push("The freehand_context tool can inspect, shorten, drop, or recall recorded tool results.");
  if (meter)
    out.push(
      "After each turn the framework appends one line with the turn number, current context size, cumulative input and output tokens including the cached share, cost when known, and elapsed time.",
    );
  out.push(
    "When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
  );
  return out.join("\n\n");
}

// Recognize only the stock OMP main prompt: role, runtime heading and the
// policy body that follows it. A project note quoting one of these lines must
// not become a replacement target.
function descriptiveNative(text: string): boolean {
  const role = /^You are omp's trusted coding assistant\.\s*$/m.test(text);
  const runtime = /^⁂ Runtime\s*$/m.test(text);
  const policy = /^⁂ Tool Policy\s*$/m.test(text);
  return role && runtime && policy;
}

function descriptiveTagBlock(text: string, tag: string): { block: string | null; rest: string } {
  const pattern = new RegExp(`(^|\\r?\\n)([ \\t]*)<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>[ \\t]*\\r?(?=\\n|$)`);
  const match = pattern.exec(text);
  if (!match) return { block: null, rest: text };
  const start = match.index + (match[1] ? match[1].length : 0);
  return {
    block: text.slice(start, match.index + match[0].length).trim(),
    rest: (text.slice(0, start) + text.slice(match.index + match[0].length)).replace(/\n{3,}/g, "\n\n"),
  };
}

// Keep the native header and skill-use instruction with the listing. Rules
// that follow the listing are extracted independently so skills:off does not
// remove project rules. Both the XML listing and the Markdown native template
// are recognized, matching prepareCatalog.
function descriptiveSkillsSection(text: string): { block: string | null; rest: string } {
  const lines = text.split(/\r?\n/);
  const xml = lines.findIndex((line) => line.trim() === "<skills>");
  const anchor =
    xml < 0
      ? lines.findIndex((line) => /^Matching skill\s*→\s*MUST read skill:\/\/\S*\s+first\.?$/.test(line.trim()))
      : -1;
  const open = xml >= 0 ? xml : anchor;
  if (open < 0) return { block: null, rest: text };
  const prefix = lines.slice(0, open).join("\n");
  for (const tag of [
    "project-context",
    "repo-rules",
    "project-rules",
    "user-instructions",
    "system-reminder",
    "file",
  ]) {
    if (prefix.lastIndexOf(`<${tag}`) > prefix.lastIndexOf(`</${tag}>`)) return { block: null, rest: text };
  }
  let close = -1;
  if (xml >= 0) {
    for (let j = open + 1; j < lines.length; j++)
      if (lines[j].trim() === "</skills>") {
        close = j;
        break;
      }
    if (close < 0) return { block: null, rest: text };
  } else {
    close = anchor;
    for (let j = anchor + 1; j < lines.length; j++) {
      const line = lines[j].trim();
      if (!line) continue;
      if (/^[-*]\s+\S/.test(line) || /^[A-Za-z0-9_.-]+:\s+\S/.test(line)) {
        close = j;
        continue;
      }
      break;
    }
  }
  let start = xml >= 0 ? open : anchor;
  for (let j = start - 1; j >= 0 && j >= start - 4; j--)
    if (lines[j].trim() === "# Skills & Rules") {
      start = j;
      break;
    }
  if (start === open && open > 0 && /^Matching skill\s*→\s*MUST read/.test(lines[open - 1].trim())) start = open - 1;
  const block = lines
    .slice(start, close + 1)
    .join("\n")
    .trim();
  const rest = lines
    .slice(0, start)
    .concat(lines.slice(close + 1))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return { block, rest };
}

function descriptiveUserSection(text: string): { block: string | null; rest: string } {
  const match = /(^|\r?\n)#{1,2} User Instructions[ \t]*\r?(?=\n|$)/.exec(text);
  if (!match) return { block: null, rest: text };
  const start = match.index + (match[1] ? match[1].length : 0);
  const close = text.indexOf("</project-context>", start);
  const end = close >= 0 ? close : text.length;
  const block = text.slice(start, end).trim();
  return { block: block || null, rest: (text.slice(0, start) + text.slice(end)).replace(/\n{3,}/g, "\n\n") };
}

function descriptiveTags(text: string): string[] {
  const out: string[] = [];
  for (const tag of DESCRIPTIVE_CONTEXT_TAGS) if (new RegExp(`<${tag}(?:\\s|>)`).test(text)) out.push(tag);
  if (/<file(?:\s|>)/.test(text) && !out.includes("repo-rules")) out.push("repo-rules");
  if (/^#{1,2} User Instructions[ \t]*\r?$/m.test(text) && !out.includes("user-instructions"))
    out.push("user-instructions");
  return out;
}

function descriptiveContextBlock(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    DESCRIPTIVE_CONTEXT_TAGS.some((tag) => new RegExp(`^<${tag}(?:\\s|>)`).test(trimmed)) ||
    /^<file(?:\s|>)/.test(trimmed) ||
    /^#{1,2} User Instructions[ \t]*\r?$/m.test(trimmed)
  );
}

function descriptiveHarnessBlock(text: string): boolean {
  if (descriptiveContextBlock(text) || /<skills>/.test(text)) return false;
  const first = text.trimStart().split(/\r?\n/, 1)[0].trim();
  return first.startsWith("You are omp's trusted coding assistant") || DESCRIPTIVE_HARNESS_STARTS[first] === true;
}

// Native descriptive template. OMP renders this file as block 0; the per-turn
// builder still filters the blocks OMP appends. The body is plain text, so a
// stray `{{`/`{%` in an address or option is a hard error rather than silently
// turning into a template expression. The copied stock skills loop is the one
// intentional template construct, and only for full/catalog.
export const DESCRIPTIVE_TEMPLATE_FILENAME = "freehand-system-prompt.md";
const STOCK_SKILLS_LOOP = `{% if skills %}
# Skills & Rules
Matching skill → MUST read skill://<name> first.
<skills>
{% for skill in skills %}
- {{ skill.name }}: {{ skill.description }}
{% endfor %}
</skills>
{% endif %}`;

function templateSafe(text: string): void {
  if (/\{\{|\{%/.test(text))
    throw new Error("Descriptive prompt text contains template syntax ({{ or {%); refusing to bake it");
}

export function descriptiveTemplateText(opts: DescriptiveOptions): string {
  if (!opts || typeof opts !== "object") throw new Error("Descriptive template options are required");
  const body = descriptiveText(
    opts.transcriptPath,
    opts.contextAccess,
    opts.meter,
    opts.transcriptScope === "full" ? "full" : "safe",
  );
  templateSafe(body);
  const withSkills = opts.skills !== "off";
  return withSkills ? `${body}\n\n${STOCK_SKILLS_LOOP}\n` : `${body}\n`;
}

export type DescriptiveTemplateWrite = { status: "written" | "unchanged"; path: string; chars: number };

export function writeDescriptiveTemplate(path: string, opts: DescriptiveOptions): DescriptiveTemplateWrite {
  if (typeof path !== "string" || !path.length || !isAbsolute(path)) throw new Error("Template path must be absolute");
  const content = descriptiveTemplateText(opts);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error("Refusing to write a prompt template through a non-regular path");
    if (readFileSync(path, "utf8") === content) return { status: "unchanged", path, chars: content.length };
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
  }
  atomicWriteFileSync(path, content, { tempPrefix: ".freehand-system-prompt-" });
  return { status: "written", path, chars: content.length };
}

function descriptiveUnknownLabel(text: string, index: number): string {
  const tag = /<\s*([A-Za-z][\w-]*)(?:\s|>)/.exec(text);
  if (tag) return `unknown:<${tag[1]}>`;
  const heading = /^(?:#{1,6}\s+|⁂\s+)(.+)$/m.exec(text);
  if (heading) return `unknown:${heading[1].trim()}`;
  return `unknown-block-${index + 1}`;
}

// Remove only the stock project footer. User-authored <critical> content is
// left intact because it does not carry the native verification footer lines.
function descriptiveCriticalFree(text: string): string {
  const without = text.replace(/<critical>([\s\S]*?)<\/critical>/g, (all, body) =>
    /Each response MUST advance the task|Before yielding, MUST verify every code change|A reply to a code change MUST name the checks/i.test(
      body,
    )
      ? ""
      : all,
  );
  return without.replace(/(^|\r?\n)⁂ Critical[ \t]*\r?(?=\n|$)/g, "$1").trim();
}

function descriptiveSkillRegistry(blocks: string[]): SkillRow[] {
  const rows: SkillRow[] = [],
    seen = new Set<string>();
  for (const block of blocks)
    for (const line of block.split(/\r?\n/)) {
      const match = /^\s*(?:[-*]\s+)?([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
      if (!match || seen.has(match[1])) continue;
      seen.add(match[1]);
      rows.push({ name: match[1], description: match[2] });
    }
  return rows;
}

function descriptiveSkillLines(blocks: string[]): boolean {
  const lines = blocks
    .flatMap((block) => block.split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => /^[-*]?\s*[A-Za-z0-9_.-]+:\s+\S/.test(line));
}

function descriptiveSkillSource(blocks: string[]): string[] {
  if (blocks.some((block) => /<skills>/.test(block))) return blocks.slice();
  const rows = blocks
    .flatMap((block) => block.split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => (/^[-*]\s+/.test(line) ? line : `- ${line}`));
  return rows.length ? [`<skills>\n${rows.join("\n")}\n</skills>`] : [];
}

// skillBlocks may be full prompt blocks (XML or Markdown) or plain
// "name: description" registry rows. Catalog mode uses row-shaped input as the
// verified registry for the base skills section, and wraps row-only input into
// a listing when the base carries no section.
function descriptiveSkills(
  sections: string[],
  opts: DescriptiveOptions,
  catalog: SkillRow[],
): { blocks: string[]; status: string } {
  const { skills: mode, skillBlocks: supplied } = opts;
  const toolVisible = opts.contextAccess !== "file";
  const original = sections.filter((section) => typeof section === "string" && section.trim());
  const extra = Array.isArray(supplied)
    ? supplied.filter((section) => typeof section === "string" && section.trim())
    : [];
  if (mode === "off") {
    if (toolVisible) {
      const source =
        opts.skillMeta !== undefined && opts.skillMeta !== null
          ? opts.skillMeta
          : extra.length
            ? extra
            : original.length
              ? descriptiveSkillRegistry(original)
              : undefined;
      for (const row of verifiedHostSkills(source, opts.cwd)) catalog.push(row);
    }
    return { blocks: [], status: "skills-off" };
  }
  if (mode === "native") {
    if (toolVisible) {
      const source =
        opts.skillMeta !== undefined && opts.skillMeta !== null
          ? opts.skillMeta
          : original.length
            ? descriptiveSkillRegistry(original)
            : undefined;
      for (const row of verifiedHostSkills(source, opts.cwd)) catalog.push(row);
    }
    return { blocks: original, status: original.length ? "skills-native" : "skills-absent" };
  }
  if (mode === "full" && !toolVisible) {
    // Search tool is closed: keep the full skill listing, synthesizing from
    // host skills if OMP's skillful=false omitted the section.
    const blocks = original.length ? original : descriptiveSkillLines(extra) ? descriptiveSkillSource(extra) : extra;
    return { blocks, status: blocks.length ? "skills-full" : "skills-absent" };
  }
  let source = original;
  let registry: SkillRow[] = [];
  if (extra.length) {
    if (descriptiveSkillLines(extra)) {
      registry = descriptiveSkillRegistry(extra);
      if (!source.length) source = descriptiveSkillSource(extra);
    } else {
      source = extra;
      registry = descriptiveSkillRegistry(extra);
    }
  }
  if (!source.length) return { blocks: [], status: "skills-absent" };
  if (!registry.length) registry = descriptiveSkillRegistry(source);
  if (!registry.length) return { blocks: source, status: "catalog-fallback:empty-registry" };
  // When action=skills search is open, full automatically compacts so full
  // descriptions are never duplicated alongside search.
  const compact = mode === "compact" || mode === "full";
  let registryWithMeta: unknown = registry;
  if (compact && opts.skillMeta !== undefined && opts.skillMeta !== null) {
    const metaByName = new Map<string, object>();
    const rawMeta: unknown = opts.skillMeta;
    if (Array.isArray(rawMeta)) {
      for (const entry of rawMeta)
        if (entry && typeof entry === "object" && typeof entry.name === "string") metaByName.set(entry.name, entry);
    } else if (rawMeta instanceof Map) {
      for (const [key, value] of rawMeta)
        if (typeof key === "string" && value && typeof value === "object") metaByName.set(key, value);
    } else if (rawMeta !== null && typeof rawMeta === "object") {
      for (const [key, value] of Object.entries(rawMeta))
        if (value && typeof value === "object") metaByName.set(key, value);
    }
    if (metaByName.size)
      registryWithMeta = registry.map((row) => {
        const meta = metaByName.get(row.name);
        return meta ? { ...meta, name: row.name, description: row.description } : row;
      });
  }
  const prepared = compact
    ? prepareCatalog(source, registryWithMeta, toolVisible, { compact: true, cwd: opts.cwd })
    : prepareCatalog(source, registry, toolVisible);
  if (prepared.status !== "prepared") return { blocks: source, status: `catalog-fallback:${prepared.status}` };
  if (toolVisible) for (const row of prepared.rows) catalog.push(row);
  return { blocks: prepared.blocks, status: compact ? "skills-compact" : "skills-catalog" };
}

// Apply the residual semantics to blocks that are not the stock base: extract
// project context, strip only the stock critical footer, drop known harness
// blocks, compress skills in catalog mode, and keep unrecognized extension
// blocks. `offsets` preserves the original block number for unknown labels.
function descriptiveResidualBlocks(
  blocks: string[],
  opts: DescriptiveOptions,
  kept: string[],
  offsets: number[],
  catalog: SkillRow[],
): string[] {
  const out: string[] = [];
  for (let n = 0; n < blocks.length; n++) {
    let block = blocks[n];
    const skills = descriptiveSkillsSection(block);
    if (skills.block) {
      const result = descriptiveSkills([skills.block], opts, catalog);
      for (const skillBlock of result.blocks) {
        const clean = skillBlock.trim();
        if (!clean) continue;
        out.push(clean);
        if (!kept.includes("skills")) kept.push("skills");
      }
      block = skills.rest;
    }
    for (const tag of DESCRIPTIVE_EXTRACT_TAGS) {
      const taken = descriptiveTagBlock(block, tag);
      if (!taken.block) continue;
      block = taken.rest;
      if (!opts.projectContext) continue;
      const text = descriptiveCriticalFree(taken.block);
      if (!text) continue;
      out.push(text);
      for (const found of descriptiveTags(taken.block)) if (!kept.includes(found)) kept.push(found);
    }
    block = descriptiveCriticalFree(block);
    if (!block.trim()) continue;
    if (descriptiveContextBlock(block)) {
      if (opts.projectContext) {
        out.push(descriptiveCriticalFree(block));
        for (const found of descriptiveTags(block)) if (!kept.includes(found)) kept.push(found);
      }
      continue;
    }
    if (descriptiveHarnessBlock(block)) continue;
    out.push(block);
    const label = descriptiveUnknownLabel(block, offsets[n] ?? n);
    if (!kept.includes(label)) kept.push(label);
  }
  return out;
}

// Project context switch for every prompt style except Descriptive (which builds its own
// prompt): removes AGENTS.md/project context, rules, workstation and user-instruction blocks
// that OMP appends, and keeps OMP's harness text, skills and runtime reminders.
const PROJECT_CONTEXT_STRIP_TAGS = DESCRIPTIVE_EXTRACT_TAGS.filter(
  (tag) => tag !== "system-reminder" && tag !== "attention",
);
export function stripProjectContext(base: string[]): { blocks: string[]; removed: string[] } {
  const removed: string[] = [];
  const note = (tags: string[]) => {
    for (const tag of tags) if (!removed.includes(tag)) removed.push(tag);
  };
  const blocks: string[] = [];
  for (const original of base) {
    let block = original;
    for (const tag of PROJECT_CONTEXT_STRIP_TAGS) {
      const taken = descriptiveTagBlock(block, tag);
      if (!taken.block) continue;
      block = taken.rest;
      note(descriptiveTags(taken.block).filter((found) => found !== "system-reminder" && found !== "attention"));
      if (!descriptiveTags(taken.block).length) note([tag]);
    }
    const user = descriptiveUserSection(block);
    if (user.block) {
      block = user.rest;
      note(["user-instructions"]);
    }
    if (block !== original && !block.trim()) continue;
    if (block === original && descriptiveContextBlock(block) && !/<(?:system-reminder|attention)[\s>]/.test(block)) {
      note(descriptiveTags(block));
      continue;
    }
    blocks.push(block);
  }
  return { blocks, removed };
}

export function verifiedHostSkills(hostSkills: unknown, cwd?: string): CatalogSkillRow[] {
  if (!Array.isArray(hostSkills) || !hostSkills.length) return [];
  const rows: SkillRow[] = [];
  const metaByName = new Map<string, HostSkillMeta>();
  const seen = new Set<string>();
  for (const entry of hostSkills) {
    let name = "";
    let description = "";
    let meta: HostSkillMeta | undefined;
    if (typeof entry === "string") {
      const match = /^\s*(?:[-*]\s+)?([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(entry);
      if (!match) continue;
      name = match[1];
      description = match[2];
    } else if (entry && typeof entry === "object") {
      const obj = entry as Record<string, unknown>;
      if (typeof obj.name !== "string" || typeof obj.description !== "string") continue;
      name = obj.name.trim();
      description = obj.description.replace(/\s+/g, " ").trim();
      if (name && description) {
        meta = {
          name,
          description,
          ...(typeof obj.filePath === "string" ? { filePath: obj.filePath } : {}),
          ...(typeof obj.baseDir === "string" ? { baseDir: obj.baseDir } : {}),
          ...(typeof obj.source === "string" ? { source: obj.source } : {}),
          ...(typeof obj.provider === "string" ? { provider: obj.provider } : {}),
          ...(typeof obj.level === "string" ? { level: obj.level } : {}),
        };
      }
    } else continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || !description || seen.has(name)) continue;
    seen.add(name);
    rows.push({ name, description });
    if (meta) metaByName.set(name, meta);
  }
  if (!rows.length) return [];
  return planCompactSkills(rows, metaByName, { cwd }).rows;
}

export function stripSkillsSection(base: string[]): { blocks: string[]; removed: boolean } {
  const blocks: string[] = [];
  let removed = false;
  for (const block of base) {
    const taken = descriptiveSkillsSection(block);
    if (!taken.block) {
      blocks.push(block);
      continue;
    }
    removed = true;
    if (taken.rest.trim()) blocks.push(taken.rest);
  }
  return { blocks, removed };
}

export function hasSkillsSection(base: string[]): boolean {
  return base.some((block) => descriptiveSkillsSection(block).block !== null);
}

export function synthesizeSkillsBlock(hostSkills: unknown): string | null {
  const rows = verifiedHostSkills(hostSkills);
  if (!rows.length) return null;
  const lines = rows.map((row) => `- ${row.name}: ${row.description}`);
  return `# Skills & Rules\nMatching skill → MUST read skill://<name> first.\n<skills>\n${lines.join("\n")}\n</skills>`;
}

export function buildDescriptivePrompt(
  base: string[],
  opts: DescriptiveOptions,
): { blocks: string[]; report: DescriptiveReport; catalog?: SkillRow[] } {
  const catalog: SkillRow[] = [];
  const originalChars =
    Array.isArray(base) && base.every((block) => typeof block === "string") ? base.join("\n").length : 0;
  const fallback = (status: string): { blocks: string[]; report: DescriptiveReport } => ({
    blocks: Array.isArray(base) ? base : [],
    report: { mode: "descriptive", status, keptSections: [], originalChars, preparedChars: originalChars },
  });
  try {
    if (!Array.isArray(base) || base.some((block) => typeof block !== "string")) return fallback("invalid-base");
    if (!opts || typeof opts !== "object") return fallback("invalid-options");
    if (opts.contextAccess !== "tool" && opts.contextAccess !== "file" && opts.contextAccess !== "both")
      return fallback("invalid-context-access");
    if (
      opts.skills !== "native" &&
      opts.skills !== "off" &&
      opts.skills !== "catalog" &&
      opts.skills !== "compact" &&
      opts.skills !== "full"
    )
      return fallback("invalid-skills-mode");
    if (typeof opts.meter !== "boolean" || typeof opts.projectContext !== "boolean") return fallback("invalid-options");
    if (opts.transcriptPath !== null && typeof opts.transcriptPath !== "string")
      return fallback("invalid-transcript-path");
    if (
      opts.skillBlocks !== undefined &&
      (!Array.isArray(opts.skillBlocks) || opts.skillBlocks.some((block) => typeof block !== "string"))
    )
      return fallback("invalid-skill-blocks");
    if (!base.length || !base.some((block) => block.trim())) return fallback("empty-base");
    if (base[0].trimStart().startsWith(DESCRIPTIVE_PREFIX)) {
      const kept: string[] = [];
      const out: string[] = [base[0]];
      const expected = descriptiveText(
        opts.transcriptPath,
        opts.contextAccess,
        opts.meter,
        opts.transcriptScope === "full" ? "full" : "safe",
      );
      // OMP renders the copied skills loop into block 0. Keep the body exact and
      const head = base[0].replace(/\r\n/g, "\n").trimStart();
      if (head.startsWith(expected)) {
        const tail = head.slice(expected.length).trim();
        if (tail) {
          out[0] = expected;
          out.push(...descriptiveResidualBlocks([tail], opts, kept, [0], catalog));
        }
      }
      out.push(
        ...descriptiveResidualBlocks(base.slice(1), opts, kept, base.map((_, index) => index).slice(1), catalog),
      );
      if (!kept.includes("skills")) {
        if (opts.skills === "compact" || opts.skills === "catalog" || opts.skills === "full") {
          const synth = descriptiveSkills([], opts, catalog);
          for (const skillBlock of synth.blocks) {
            const clean = skillBlock.trim();
            if (!clean) continue;
            out.push(clean);
            if (!kept.includes("skills")) kept.push("skills");
          }
        } else if (
          (opts.skills === "off" || opts.skills === "native") &&
          opts.contextAccess !== "file" &&
          !catalog.length
        ) {
          const source = opts.skillMeta !== undefined && opts.skillMeta !== null ? opts.skillMeta : opts.skillBlocks;
          for (const row of verifiedHostSkills(source, opts.cwd)) catalog.push(row);
        }
      }
      return {
        blocks: out,
        catalog,
        report: {
          mode: "descriptive",
          status: "already-descriptive",
          keptSections: kept,
          originalChars,
          preparedChars: out.join("\n").length,
        },
      };
    }
    const candidates = base.map((block, index) => ({ block, index })).filter(({ block }) => descriptiveNative(block));
    if (!candidates.length) return fallback("native-prompt-not-found");
    if (candidates.length > 1) return fallback("ambiguous-native-prompt");

    const stockIndex = candidates[0].index;
    let stock = base[stockIndex];
    const skillSections: string[] = [];
    const stockSkills = descriptiveSkillsSection(stock);
    if (stockSkills.block) {
      skillSections.push(stockSkills.block);
      stock = stockSkills.rest;
    }
    const contextPieces: Array<{ text: string; tags: string[] }> = [];
    for (const tag of DESCRIPTIVE_EXTRACT_TAGS) {
      const taken = descriptiveTagBlock(stock, tag);
      if (!taken.block) continue;
      stock = taken.rest;
      if (opts.projectContext) {
        const text = descriptiveCriticalFree(taken.block);
        if (text) contextPieces.push({ text, tags: descriptiveTags(taken.block) });
      }
    }
    const userTake = descriptiveUserSection(stock);
    if (userTake.block) {
      stock = userTake.rest;
      if (opts.projectContext) {
        const text = descriptiveCriticalFree(userTake.block);
        if (text) contextPieces.push({ text, tags: descriptiveTags(userTake.block) });
      }
    }

    const cleaned = base.map((block, index) => {
      if (index === stockIndex) return "";
      const skills = descriptiveSkillsSection(block);
      if (skills.block) {
        skillSections.push(skills.block);
        return skills.rest;
      }
      return block;
    });
    const skillResult = descriptiveSkills(skillSections, opts, catalog);
    const out: string[] = [
      descriptiveText(
        opts.transcriptPath,
        opts.contextAccess,
        opts.meter,
        opts.transcriptScope === "full" ? "full" : "safe",
      ),
    ];
    const kept: string[] = [];
    const add = (text: string, tags: string[] = []) => {
      const clean = text.trim();
      if (!clean) return;
      out.push(clean);
      for (const tag of tags) if (!kept.includes(tag)) kept.push(tag);
    };
    for (let i = 0; i < base.length; i++) {
      if (i === stockIndex) {
        for (const piece of contextPieces) add(piece.text, piece.tags);
        for (const block of skillResult.blocks) add(block, ["skills"]);
        continue;
      }
      let block = cleaned[i];
      for (const tag of DESCRIPTIVE_EXTRACT_TAGS) {
        const taken = descriptiveTagBlock(block, tag);
        if (!taken.block) continue;
        block = taken.rest;
        if (opts.projectContext) {
          const text = descriptiveCriticalFree(taken.block);
          if (text) add(text, descriptiveTags(taken.block));
        }
      }
      block = descriptiveCriticalFree(block);
      if (!block.trim()) continue;
      if (descriptiveContextBlock(block)) {
        if (opts.projectContext) add(descriptiveCriticalFree(block), descriptiveTags(block));
        continue;
      }
      if (descriptiveHarnessBlock(block)) continue;
      add(block, [descriptiveUnknownLabel(block, i)]);
    }
    const status = skillResult.status.startsWith("catalog-fallback") ? "prepared-catalog-fallback" : "prepared";
    return {
      blocks: out,
      catalog,
      report: { mode: "descriptive", status, keptSections: kept, originalChars, preparedChars: out.join("\n").length },
    };
  } catch {
    return fallback("internal-error");
  }
}

// Fixed, read-only settings registry queries. Do not enumerate settings or
// return credentials, arbitrary objects, rule content, or user prompt text.
