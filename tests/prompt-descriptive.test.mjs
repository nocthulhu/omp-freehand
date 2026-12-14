import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDescriptivePrompt,
  descriptiveTemplateText,
  writeDescriptiveTemplate,
  DESCRIPTIVE_TEMPLATE_FILENAME,
} from "../src/prompt.ts";
import {
  stockPrompt,
  projectContext,
  memoryContext,
  userInstructions,
  unknownContext,
} from "./fixtures/prompt-descriptive.ts";

const base = [stockPrompt, projectContext, memoryContext, userInstructions, unknownContext];
const options = (more = {}) => ({
  transcriptPath: "F:/tmp/freehand-transcript.md",
  contextAccess: "both",
  meter: true,
  projectContext: true,
  skills: "native",
  ...more,
});
const full = () => buildDescriptivePrompt(base, options());
const all = (blocks) => blocks.join("\n");
const words = (text) => text.split(/\s+/).filter(Boolean).length;

test("description is present, runtime-only, and about 200 words", () => {
  const { blocks, report } = full();
  assert.equal(report.mode, "descriptive");
  assert.equal(report.status, "prepared");
  assert.ok(words(blocks[0]) >= 140 && words(blocks[0]) <= 260, `description words: ${words(blocks[0])}`);
  assert.match(blocks[0], /One loop sends this conversation/);
  assert.match(blocks[0], /tools available are whatever is active/);
  assert.match(blocks[0], /bash as the primary shell/);
  assert.match(blocks[0], /F:\/tmp\/freehand-transcript\.md/);
  assert.match(blocks[0], /edits are reversible/);
  assert.match(blocks[0], /freehand_context tool can inspect, shorten, drop, or recall/);
  assert.match(
    blocks[0],
    /turn number, current context size, cumulative input and output tokens including the cached share, cost when known, and elapsed time/,
  );
  assert.match(blocks[0], /reply without calling a tool/);
  assert.equal(report.originalChars, base.join("\n").length);
  assert.equal(report.preparedChars, all(blocks).length);
});

test("every context-access and meter combination keeps the description in range", () => {
  for (const contextAccess of ["tool", "file", "both"])
    for (const meter of [false, true]) {
      const { blocks } = buildDescriptivePrompt(base, options({ contextAccess, meter }));
      const count = words(blocks[0]);
      assert.ok(count >= 140 && count <= 260, `${contextAccess}/${meter}: ${count}`);
      if (contextAccess === "tool") assert.doesNotMatch(blocks[0], /editable context/);
      else assert.match(blocks[0], /editable context/);
      if (contextAccess === "file") assert.doesNotMatch(blocks[0], /freehand_context tool/);
      else assert.match(blocks[0], /freehand_context tool/);
      if (meter) assert.match(blocks[0], /After each turn the framework appends one line/);
      else assert.doesNotMatch(blocks[0], /After each turn the framework appends one line/);
    }
});

test("harness behavioral sections are removed", () => {
  const text = all(full().blocks);
  for (const marker of [
    "⁂ Tool Policy",
    "⁂ Workflow",
    "⁂ Delivery",
    "⁂ Critical",
    "# Engineering",
    "# Personality",
    "# General",
    "# Tool I/O",
    "# Specialized Tools",
    "# Exploration",
    "# Delegation",
    "## Delegation gates",
    "# 1. Before Editing",
    "# 2. Verify",
    "# 3. Cleanup",
    "# Tool Inventory",
    "# Internal URLs",
    "Every turn costs seconds",
    "Delegation default",
    "NEVER yield while actionable work remains",
    "Before yielding, MUST verify every code change",
  ])
    assert.ok(!text.includes(marker), `removed ${marker}`);
});

test("project, instruction, workstation, memory and user blocks follow the flag", () => {
  const kept = full();
  const text = all(kept.blocks);
  assert.match(text, /PROJECT_AGENTS_MARKER_7f3a/);
  assert.match(text, /MEMORY_MARKER_9c1d/);
  assert.match(text, /USER_CONSTRAINT_MARKER_4b2e/);
  assert.match(text, /UNKNOWN_MARKER_2a8f/);
  assert.match(text, /<project-context>/);
  assert.match(text, /<workstation>/);
  assert.match(text, /<repo-rules>/);
  assert.match(text, /<file path="F:\/Workplace\/OmpFreehandPlugin\/AGENTS.md">/);
  assert.match(text, /<memory-context>/);
  assert.match(text, /<user-instructions>/);
  for (const section of [
    "project-context",
    "workstation",
    "repo-rules",
    "memory-context",
    "user-instructions",
    "generic-rules",
    "domain-rules",
  ]) {
    assert.ok(kept.report.keptSections.includes(section), `kept ${section}`);
  }
  assert.ok(
    kept.report.keptSections.some((section) => section.startsWith("unknown:")),
    "unknown block listed",
  );

  const omitted = buildDescriptivePrompt(base, options({ projectContext: false }));
  const compact = all(omitted.blocks);
  for (const marker of [
    "PROJECT_AGENTS_MARKER_7f3a",
    "MEMORY_MARKER_9c1d",
    "USER_CONSTRAINT_MARKER_4b2e",
    "<project-context>",
    "<workstation>",
    "<repo-rules>",
    "<memory-context>",
    "<user-instructions>",
  ]) {
    assert.ok(!compact.includes(marker), `omitted ${marker}`);
  }
  assert.match(compact, /UNKNOWN_MARKER_2a8f/);
  assert.ok(
    omitted.report.keptSections.some((section) => section.startsWith("unknown:")),
    "unknown block still listed",
  );
});

test("skills native, off, full, and catalog follow Option 3 and search visibility", () => {
  const offWithSearch = buildDescriptivePrompt(base, options({ skills: "off", contextAccess: "both" }));
  assert.doesNotMatch(all(offWithSearch.blocks), /<skills>|Skill catalog:|Reviews code changes/);
  assert.ok(!offWithSearch.report.keptSections.includes("skills"));
  assert.deepEqual(
    offWithSearch.catalog.map((r) => r.name),
    ["review", "test"],
    "off keeps action=skills searchable when freehand_context is visible",
  );

  const offFileOnly = buildDescriptivePrompt(base, options({ skills: "off", contextAccess: "file" }));
  assert.doesNotMatch(all(offFileOnly.blocks), /<skills>|Skill catalog:|Reviews code changes/);
  assert.deepEqual(offFileOnly.catalog, []);

  const nativeSkills = full();
  assert.match(all(nativeSkills.blocks), /<skills>/);
  assert.match(all(nativeSkills.blocks), /# Skills & Rules/);
  assert.match(all(nativeSkills.blocks), /Reviews code changes for correctness/);
  assert.ok(nativeSkills.report.keptSections.includes("skills"));

  // Native respects OMP omitting <skills> (skillful=false) even if skillBlocks are supplied.
  const stockWithoutSkills = base.map((b) => b.replace(/# Skills & Rules[\s\S]*?<\/skills>/, ""));
  const nativeAbsent = buildDescriptivePrompt(
    stockWithoutSkills,
    options({ skills: "native", skillBlocks: ["- review: Reviews code changes"] }),
  );
  assert.doesNotMatch(all(nativeAbsent.blocks), /<skills>/);

  // Option 3: full with search open automatically compacts instead of duplicating full descriptions.
  const fullWithSearch = buildDescriptivePrompt(base, options({ skills: "full", contextAccess: "both" }));
  const fullSearchText = all(fullWithSearch.blocks);
  assert.match(fullSearchText, /Skill catalog: search the verified descriptions with freehand_context action=skills/);
  assert.match(fullSearchText, /- review\b/);
  assert.doesNotMatch(fullSearchText, /Reviews code changes for correctness/);
  assert.deepEqual(
    fullWithSearch.catalog.map((r) => r.name),
    ["review", "test"],
  );

  // Full with search closed (file-only) keeps the full descriptions and synthesizes if OMP omitted them.
  const fullFileOnly = buildDescriptivePrompt(
    stockWithoutSkills,
    options({
      skills: "full",
      contextAccess: "file",
      skillBlocks: ["- review: Reviews code changes for correctness"],
    }),
  );
  assert.match(all(fullFileOnly.blocks), /Reviews code changes for correctness/);
  assert.ok(fullFileOnly.report.keptSections.includes("skills"));

  const catalog = buildDescriptivePrompt(base, options({ skills: "catalog" }));
  const catalogText = all(catalog.blocks);
  assert.match(catalogText, /<skills>/);
  assert.match(
    catalogText,
    /Skill catalog: search the verified descriptions with freehand_context action=skills and query=<keywords>\./,
  );
  assert.match(catalogText, /- review\b/);
  assert.doesNotMatch(catalogText, /Reviews code changes for correctness/);
  assert.ok(catalog.report.keptSections.includes("skills"));
  assert.equal(catalog.report.status, "prepared");
});

test("catalog keeps verified descriptions when the search tool is file-only", () => {
  const result = buildDescriptivePrompt(base, options({ skills: "catalog", contextAccess: "file" }));
  const text = all(result.blocks);
  assert.match(text, /- review: Reviews code changes for correctness/);
  assert.match(text, /- test: Runs the project's tests/);
  assert.doesNotMatch(text, /Skill catalog:/);
  assert.doesNotMatch(text, /freehand_context action=skills/);
  assert.deepEqual(result.catalog, []);
  assert.equal(result.report.status, "prepared-catalog-fallback");
});

test("catalog can use supplied skill blocks instead of the stock section", () => {
  const long = "A supplied skill description with enough detail to be projected. ".repeat(12);
  const result = buildDescriptivePrompt(
    base,
    options({
      skills: "catalog",
      skillBlocks: [`<skills>\n- extra: ${long}\n</skills>`],
    }),
  );
  const text = all(result.blocks);
  assert.match(text, /- extra\b/);
  assert.doesNotMatch(text, /A supplied skill description with enough detail/);
  assert.equal(result.report.status, "prepared");
});

test("unexpected input falls back unchanged with an explanatory status", () => {
  const plain = ["An unrelated project note.", "<project-context>not the stock layout</project-context>"];
  const result = buildDescriptivePrompt(plain, options());
  assert.deepEqual(result.blocks, plain);
  assert.equal(result.report.status, "native-prompt-not-found");
  assert.equal(result.report.preparedChars, result.report.originalChars);

  const invalid = buildDescriptivePrompt(base, options({ contextAccess: "invalid" }));
  assert.deepEqual(invalid.blocks, base);
  assert.equal(invalid.report.status, "invalid-context-access");

  assert.doesNotThrow(() => buildDescriptivePrompt(null, options()));
  assert.equal(buildDescriptivePrompt(null, options()).report.status, "invalid-base");
});

test("preparation is deterministic and idempotent", () => {
  const first = full(),
    second = full();
  assert.deepEqual(second, first);
  const repeated = buildDescriptivePrompt(first.blocks, options());
  assert.deepEqual(repeated.blocks, first.blocks);
  assert.equal(repeated.report.status, "already-descriptive");
  assert.ok(repeated.blocks[0].startsWith("You are a coding agent running in OMP."));
});

test("native template body is prefix-first and template-syntax safe; the stock skills loop is full/catalog only", () => {
  const fullText = descriptiveTemplateText(options({ skills: "full" }));
  assert.ok(fullText.startsWith("You are a coding agent running in OMP."));
  const body = fullText.split("\n\n{% if skills %}")[0];
  assert.doesNotMatch(body, /\{\{|\{%/);
  assert.match(fullText, /\{% if skills %\}\n# Skills & Rules\nMatching skill → MUST read skill:\/\/<name> first\./);
  assert.match(
    fullText,
    /\{% for skill in skills %\}\n- \{\{ skill\.name \}\}: \{\{ skill\.description \}\}\n\{% endfor %\}/,
  );
  assert.match(descriptiveTemplateText(options({ skills: "catalog" })), /\{% for skill in skills %\}/);
  assert.doesNotMatch(descriptiveTemplateText(options({ skills: "off" })), /\{\{|\{%/);
  assert.throws(
    () => descriptiveTemplateText(options({ transcriptPath: "C:/{{not-a-variable}}/transcript.md" })),
    /template syntax/,
  );
});

test("native template writes once and rewrites only when its content changes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-template-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, DESCRIPTIVE_TEMPLATE_FILENAME);
  assert.equal(writeDescriptiveTemplate(file, options({ skills: "full" })).status, "written");
  const first = fs.readFileSync(file, "utf8");
  assert.ok(first.startsWith("You are a coding agent running in OMP."));
  assert.match(first, /\{% for skill in skills %\}/);
  assert.equal(writeDescriptiveTemplate(file, options({ skills: "full" })).status, "unchanged");
  assert.equal(writeDescriptiveTemplate(file, options({ skills: "off" })).status, "written");
  const changed = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(changed, /\{\{|\{%/);
  assert.match(changed, /tools available are whatever is active/);
});

test("a native descriptive block still filters residual project context, critical footer and extensions", () => {
  const first = full();
  const critical = [
    "<critical>",
    "- Each response MUST advance the task; completion only stopping condition.",
    "- Before yielding, MUST verify every code change after your last edit: the cheapest checks that cover it.",
    "</critical>",
  ].join("\n");
  const extension = "<extension-context>\nOTHER_EXTENSION_MARKER_91aa: kept.\n</extension-context>";
  const native = [first.blocks[0], projectContext, critical, extension];
  const kept = buildDescriptivePrompt(native, options({ projectContext: true }));
  assert.equal(kept.report.status, "already-descriptive");
  const keptText = all(kept.blocks);
  assert.match(keptText, /PROJECT_AGENTS_MARKER_7f3a/);
  assert.match(keptText, /OTHER_EXTENSION_MARKER_91aa/);
  assert.doesNotMatch(keptText, /Before yielding, MUST verify every code change/);
  assert.ok(kept.report.keptSections.includes("project-context"));
  assert.ok(kept.report.keptSections.some((section) => section.startsWith("unknown:")));

  const omitted = buildDescriptivePrompt(native, options({ projectContext: false }));
  const omittedText = all(omitted.blocks);
  assert.doesNotMatch(omittedText, /PROJECT_AGENTS_MARKER_7f3a|<project-context>/);
  assert.match(omittedText, /OTHER_EXTENSION_MARKER_91aa/);
});

test("already-descriptive and stock-base paths produce equivalent output", () => {
  const skillsOnly = stockPrompt.replace(/\n<generic-rules>[\s\S]*?<\/domain-rules>\n/, "\n");
  const fixtures = [skillsOnly, projectContext, memoryContext, userInstructions, unknownContext];
  for (const skills of ["full", "catalog", "off"]) {
    const stock = buildDescriptivePrompt(fixtures, options({ skills }));
    const skillBlock = stock.blocks.find((block) => block.includes("<skills>"));
    const native = [
      skillBlock ? `${stock.blocks[0]}\n\n${skillBlock}` : stock.blocks[0],
      projectContext,
      memoryContext,
      userInstructions,
      unknownContext,
    ];
    const already = buildDescriptivePrompt(native, options({ skills }));
    assert.deepEqual(already.blocks, stock.blocks, `skills=${skills}`);
    assert.equal(already.report.status, "already-descriptive");
  }
  const stockOffContext = buildDescriptivePrompt(fixtures, options({ projectContext: false }));
  const skillBlock = stockOffContext.blocks.find((block) => block.includes("<skills>"));
  const nativeOffContext = [
    skillBlock ? `${stockOffContext.blocks[0]}\n\n${skillBlock}` : stockOffContext.blocks[0],
    projectContext,
    memoryContext,
    userInstructions,
    unknownContext,
  ];
  assert.deepEqual(
    buildDescriptivePrompt(nativeOffContext, options({ projectContext: false })).blocks,
    stockOffContext.blocks,
  );
});

test("a stale stock base keeps the regex path, not the already-descriptive shortcut", () => {
  const stale = buildDescriptivePrompt(base, options());
  assert.equal(stale.report.status, "prepared");
  assert.match(stale.blocks[0], /One loop sends this conversation/);
  assert.doesNotMatch(all(stale.blocks), /⁂ Tool Policy|⁂ Workflow|Before yielding, MUST verify every code change/);
});
