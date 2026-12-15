import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import {
  classifySkillScope,
  formatCompactSkillSummary,
  isManagedSkill,
  normalizeProjectPath,
  parseProvenanceProjects,
  pathMatchesProject,
  planCompactSkills,
  readSkillProvenanceProjects,
  searchSkillCatalog,
  skillCacheFingerprint,
  skillFamilyKey,
} from "../src/skills.ts";
import { buildDescriptivePrompt, prepareCatalog, prepareSelectedTactics } from "../src/prompt.ts";
import { prepareCached, promptCacheKey, samePromptKey } from "../src/perf.ts";
import {
  stockPrompt,
  projectContext,
  memoryContext,
  userInstructions,
  unknownContext,
} from "./fixtures/prompt-descriptive.ts";
import { host, j, temp } from "./helpers/freehand-host.mjs";

const desc = (label) =>
  `${label} with detailed setup, validation, and reporting guidance for everyday release work. `.repeat(3).trim();

function writeManagedSkill(root, label, projects) {
  const file = path.join(root, "managed-skills", label, "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    [
      "---",
      `name: ${label}`,
      `description: Managed ${label} skill fixture.`,
      "x-omp-provenance:",
      "  projects:",
      ...projects.map((project) => `    - ${JSON.stringify(project)}`),
      "---",
      `# ${label}`,
      "",
    ].join("\n"),
  );
  return file;
}

const row = (name, extra = {}) => ({ name, description: desc(name), ...extra });
const metaMap = (entries) => new Map(entries.map((entry) => [entry.name, entry]));
const byName = (rows) => new Map(rows.map((entry) => [entry.name, entry]));
const skillLines = (entries) => entries.map((entry) => `- ${entry.name}: ${entry.description}`);
const xmlBlock = (entries) => `<skills>\n${skillLines(entries).join("\n")}\n</skills>`;
const markdownBlock = (entries) =>
  ["# Skills & Rules", "Matching skill → MUST read skill:// first.", ...skillLines(entries)].join("\n");
const innerLines = (text) => {
  const open = text.indexOf("<skills>");
  const close = text.indexOf("</skills>");
  assert.ok(open >= 0 && close > open, "expected a skills block");
  return text
    .slice(open + "<skills>".length, close)
    .split("\n")
    .filter((line) => line.trim() !== "");
};

// Thirteen verified skills: one project skill, one managed skill whose
// provenance matches cwd, a five-member global family, two foreign-project
// managed skills, and four ungrouped global fillers.
function compactFixture(t) {
  const root = temp(t);
  const managedRoot = temp(t);
  const cwd = path.join(root, "project");
  const entries = [
    row("proj-local", { level: "project" }),
    row("team-managed", {
      provider: "omp-managed",
      filePath: writeManagedSkill(managedRoot, "team-managed", [cwd]),
    }),
    row("verunex-a"),
    row("verunex-b"),
    row("verunex-c"),
    row("verunex-d"),
    row("verunex-e"),
    row("foreign-one", {
      provider: "omp-managed",
      filePath: writeManagedSkill(managedRoot, "foreign-one", ["/work/other-project"]),
    }),
    row("foreign-two", {
      provider: "omp-managed",
      filePath: writeManagedSkill(managedRoot, "foreign-two", ["/work/other-project"]),
    }),
    row("alpha"),
    row("beta"),
    row("gamma"),
    row("delta"),
  ];
  return { cwd, entries, managedRoot };
}

// 1. Path normalization and matching -------------------------------------------------

test("normalizeProjectPath handles Windows drives, POSIX paths, and dot segments", () => {
  assert.equal(normalizeProjectPath("F:\\Workplace\\Foo\\"), "f:/workplace/foo");
  assert.equal(normalizeProjectPath("f:/workplace//foo/./sub/../bar"), "f:/workplace/foo/bar");
  assert.equal(normalizeProjectPath("/a//b/./c/../d"), "/a/b/d");
  assert.equal(normalizeProjectPath("/"), "/");
  assert.equal(normalizeProjectPath("C:/"), "c:/");
  assert.equal(normalizeProjectPath(""), "");
});

test("pathMatchesProject matches descendants but never a bare root or sibling prefix", () => {
  assert.equal(pathMatchesProject("F:\\Workplace\\Foo\\sub", "f:/workplace/foo"), true);
  assert.equal(pathMatchesProject("f:/workplace/foo", "F:\\Workplace\\Foo"), true);
  assert.equal(pathMatchesProject("/a/b/c", "/a/b"), true);
  assert.equal(pathMatchesProject("/a/b", "/a/b/c"), false);
  assert.equal(pathMatchesProject("/a/b", "/a/bar"), false, "sibling prefix must not match");
  assert.equal(pathMatchesProject("/a/barista", "/a/bar"), false, "string prefix without a separator must not match");
  assert.equal(pathMatchesProject("/anything/at/all", "/"), false, "bare root never matches");
  assert.equal(pathMatchesProject("F:/workplace/foo", "C:/"), false, "bare drive never matches");
  assert.equal(pathMatchesProject("F:/workplace/foo", "D:\\"), false);
  assert.equal(pathMatchesProject("", "/a/b"), false);
});

// 1. Provenance parsing -------------------------------------------------------------

test("parseProvenanceProjects reads a quoted and unquoted YAML block list", () => {
  const frontmatter = String.raw`---
name: mixed-paths
x-omp-provenance:
  source: test-suite
  projects:
    - "F:\Workplace\Foo"
    - '/a/b'
    - C:\plain\path
    - /posix/path
---
# Body
`;
  assert.deepEqual(parseProvenanceProjects(frontmatter), [
    "F:\\Workplace\\Foo",
    "/a/b",
    "C:\\plain\\path",
    "/posix/path",
  ]);
});

test("parseProvenanceProjects reads inline arrays and ignores projects outside provenance", () => {
  const inline = [
    "---",
    "projects:",
    "  - /outside",
    "x-omp-provenance:",
    `  projects: ["/a/b", '/c/d', /e/f]`,
    "---",
    "",
  ].join("\n");
  assert.deepEqual(parseProvenanceProjects(inline), ["/a/b", "/c/d", "/e/f"]);

  const beforeAndAfter = [
    "---",
    "x-omp-provenance:",
    "  projects:",
    "    - /inside",
    "projects:",
    "  - /after-provenance",
    "---",
    "",
  ].join("\n");
  assert.deepEqual(parseProvenanceProjects(beforeAndAfter), ["/inside"]);
});

test("parseProvenanceProjects ignores body text after the closing delimiter", () => {
  const bodyOnly = [
    "---",
    "name: no-provenance-here",
    "---",
    "x-omp-provenance:",
    "  projects:",
    "    - /body-only",
    "",
  ].join("\n");
  assert.deepEqual(parseProvenanceProjects(bodyOnly), []);

  const withBody = [
    "---",
    "x-omp-provenance:",
    "  projects: [/frontmatter]",
    "---",
    "x-omp-provenance:",
    "  projects: [/body]",
    "",
  ].join("\n");
  assert.deepEqual(parseProvenanceProjects(withBody), ["/frontmatter"]);

  assert.deepEqual(parseProvenanceProjects("---\nx-omp-provenance:\n  projects: [/unterminated]\n"), []);
  assert.deepEqual(parseProvenanceProjects(""), []);
});

test("readSkillProvenanceProjects reads, caches, and refreshes on mtime/size change", (t) => {
  const dir = temp(t);
  const file = path.join(dir, "SKILL.md");
  const write = (projects, extra = "") =>
    fs.writeFileSync(
      file,
      `---\nname: cached\nx-omp-provenance:\n  projects:\n${projects.map((p) => `    - ${p}`).join("\n")}\n---\n# Cached\n${extra}`,
    );
  write(["/work/one"]);
  assert.deepEqual(readSkillProvenanceProjects(file), ["/work/one"]);

  // Mutating the returned array must not poison the cached copy.
  const first = readSkillProvenanceProjects(file);
  first.push("/mutated");
  assert.deepEqual(readSkillProvenanceProjects(file), ["/work/one"]);

  write(["/work/two"], "<!-- padding changes the size too -->\n");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
  assert.deepEqual(readSkillProvenanceProjects(file), ["/work/two"]);
});

test("readSkillProvenanceProjects returns null for missing files and files without frontmatter", (t) => {
  const dir = temp(t);
  assert.equal(readSkillProvenanceProjects(path.join(dir, "missing", "SKILL.md")), null);

  const plain = path.join(dir, "plain.md");
  fs.writeFileSync(plain, "# Title\nprojects:\n  - /nowhere\n");
  assert.equal(readSkillProvenanceProjects(plain), null);

  const empty = path.join(dir, "empty.md");
  fs.writeFileSync(empty, "");
  assert.equal(readSkillProvenanceProjects(empty), null);

  const noProvenance = path.join(dir, "bare.md");
  fs.writeFileSync(noProvenance, "---\nname: bare\n---\n# Bare\n");
  assert.deepEqual(readSkillProvenanceProjects(noProvenance), []);
});

// 2. Scope classification and compact folding ----------------------------------------

test("classifySkillScope and isManagedSkill cover level, paths under cwd, and managed markers", (t) => {
  const root = temp(t);
  const managedFile = writeManagedSkill(root, "team-one", ["/work/alpha"]);
  assert.equal(classifySkillScope({ level: "project" }, "/work/alpha"), "project");
  assert.equal(classifySkillScope({ baseDir: "/work/alpha/skills/local" }, "/work/alpha"), "project");
  assert.equal(classifySkillScope({ filePath: "/work/alpha/.omp/skills/local/SKILL.md" }, "/work/alpha"), "project");
  assert.equal(classifySkillScope({ baseDir: "/work/other/skills/x" }, "/work/alpha"), "global");
  assert.equal(classifySkillScope({ provider: "omp-managed", filePath: managedFile }, "/work/alpha"), "project");
  assert.equal(classifySkillScope({ provider: "omp-managed", filePath: managedFile }, "/work/beta"), "foreign-project");
  assert.equal(classifySkillScope({}, "/work/alpha"), "global");

  assert.equal(isManagedSkill({ provider: "omp-managed" }), true);
  assert.equal(isManagedSkill({ source: "omp-managed" }), true);
  assert.equal(isManagedSkill({ filePath: "/x/managed-skills/y/SKILL.md" }), true);
  assert.equal(isManagedSkill({ baseDir: "managed-skills/y" }), true);
  assert.equal(isManagedSkill({ provider: "user", filePath: "/x/skills/y/SKILL.md" }), false);
  assert.equal(skillFamilyKey("verunex-backup"), "verunex-*");
  assert.equal(skillFamilyKey("a-b"), null);
  assert.equal(skillFamilyKey("single"), null);
  assert.equal(skillFamilyKey("foo/bar"), "foo/*");
});

test("planCompactSkills keeps level-project and under-cwd skills visible below the threshold", () => {
  const cwd = "/work/alpha";
  const entries = [
    row("local-level", { level: "project" }),
    row("local-path", { baseDir: "/work/alpha/skills/local" }),
    row("local-file", { filePath: "/work/alpha/.omp/skills/local-file/SKILL.md" }),
    row("elsewhere", { baseDir: "/work/other/skills/x" }),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd });
  const scopes = byName(plan.rows);
  assert.equal(scopes.get("local-level").scope, "project");
  assert.equal(scopes.get("local-path").scope, "project");
  assert.equal(scopes.get("local-file").scope, "project");
  assert.equal(scopes.get("elsewhere").scope, "global");
  assert.equal(plan.foldedCount, 0);
  assert.deepEqual(plan.families, []);
  assert.equal(plan.visible.size, 4);
});

test("planCompactSkills folds foreign-project managed skills even below the total threshold", (t) => {
  const root = temp(t);
  const entries = [
    row("team-one", { provider: "omp-managed", filePath: writeManagedSkill(root, "team-one", ["/work/alpha"]) }),
    row("team-two", { filePath: writeManagedSkill(root, "team-two", ["/work"]) }),
    row("remote-one", { provider: "omp-managed", filePath: writeManagedSkill(root, "remote-one", ["/work/beta"]) }),
    row("remote-two", { source: "omp-managed", filePath: writeManagedSkill(root, "remote-two", ["/other"]) }),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd: "/work/alpha" });
  const scopes = byName(plan.rows);
  assert.equal(scopes.get("team-one").scope, "project", "matching provenance is visible");
  assert.equal(
    scopes.get("team-two").scope,
    "project",
    "ancestor provenance matches; /managed-skills/ path marks it managed",
  );
  assert.equal(scopes.get("remote-one").scope, "foreign-project");
  assert.equal(scopes.get("remote-two").scope, "foreign-project");
  assert.equal(plan.foldedCount, 2);
  assert.deepEqual([...plan.visible].sort(), ["team-one", "team-two"]);
  assert.deepEqual(plan.families, [{ family: "remote-*", count: 2, partial: false, scope: "foreign-project" }]);
  assert.equal(
    formatCompactSkillSummary(plan.families, "freehand_context"),
    "Grouped/other-project skills (search via freehand_context action=skills): remote-* (2)",
  );
});

test("planCompactSkills folds a global family at twelve total but keeps pairs visible", () => {
  const entries = [
    row("verunex-a"),
    row("verunex-b"),
    row("verunex-c"),
    row("pair-one"),
    row("pair-two"),
    row("alpha"),
    row("beta"),
    row("gamma"),
    row("delta"),
    row("epsilon"),
    row("zeta"),
    row("eta"),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd: "/work/alpha" });
  assert.equal(plan.foldedCount, 3);
  assert.equal(plan.visible.has("pair-one"), true);
  assert.equal(plan.visible.has("pair-two"), true);
  assert.equal(plan.visible.has("verunex-a"), false);
  assert.deepEqual(plan.families, [{ family: "verunex-*", count: 3, partial: false, scope: "grouped" }]);
});

test("planCompactSkills leaves every global skill visible below twelve total", () => {
  const entries = [
    row("verunex-a"),
    row("verunex-b"),
    row("verunex-c"),
    row("verunex-d"),
    row("verunex-e"),
    row("alpha"),
    row("beta"),
    row("gamma"),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd: "/work/alpha" });
  assert.equal(plan.foldedCount, 0);
  assert.deepEqual(plan.families, []);
  assert.equal(plan.visible.size, entries.length);
});

test("planCompactSkills merges singleton foreign skills into other-projects, sorted last", (t) => {
  const root = temp(t);
  const entries = [
    row("verunex-a"),
    row("verunex-b"),
    row("verunex-c"),
    row("verunex-d"),
    row("verunex-e"),
    row("solo-foreign", { provider: "omp-managed", filePath: writeManagedSkill(root, "solo-foreign", ["/work/beta"]) }),
    row("lone-foreign", {
      provider: "omp-managed",
      filePath: writeManagedSkill(root, "lone-foreign", ["/work/gamma"]),
    }),
    row("alpha"),
    row("beta"),
    row("gamma"),
    row("delta"),
    row("epsilon"),
    row("zeta"),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd: "/work/alpha" });
  assert.equal(plan.foldedCount, 7);
  assert.deepEqual(
    plan.families.map((family) => family.family),
    ["verunex-*", "other-projects"],
  );
  assert.deepEqual(plan.families.at(-1), {
    family: "other-projects",
    count: 2,
    partial: false,
    scope: "foreign-project",
  });
  const summary = formatCompactSkillSummary(plan.families, "freehand_context");
  assert.match(summary, /verunex-\* \(5\), other-projects \(2\)$/);
});

test("planCompactSkills marks a family partial when a project skill stays visible", () => {
  const entries = [
    row("omp-local", { level: "project" }),
    row("omp-alpha"),
    row("omp-beta"),
    row("omp-gamma"),
    row("alpha"),
    row("beta"),
    row("gamma"),
    row("delta"),
    row("epsilon"),
    row("zeta"),
    row("eta"),
    row("theta"),
  ];
  const plan = planCompactSkills(entries, metaMap(entries), { cwd: "/work/alpha" });
  assert.equal(plan.visible.has("omp-local"), true);
  assert.deepEqual(plan.families, [{ family: "omp-*", count: 3, partial: true, scope: "grouped" }]);
  assert.equal(
    formatCompactSkillSummary(plan.families, "freehand_context"),
    "Grouped/other-project skills (search via freehand_context action=skills): omp-* (+3)",
  );
  assert.equal(formatCompactSkillSummary([], "freehand_context"), "");
});

// 3. Ranked local search --------------------------------------------------------------

test("searchSkillCatalog with an empty query orders project, global, foreign and summarizes families", () => {
  const catalog = [
    { name: "foreign-a", description: "foreign entry", scope: "foreign-project", family: "foreign-*" },
    { name: "verunex-a", description: "global entry", scope: "global", family: "verunex-*" },
    { name: "verunex-local", description: "project entry", scope: "project", family: "verunex-*" },
    { name: "verunex-b", description: "global entry", scope: "global", family: "verunex-*" },
    { name: "alpha", description: "plain entry", scope: "global" },
  ];
  const found = searchSkillCatalog(catalog, "");
  assert.deepEqual(
    found.results.map((entry) => entry.name),
    ["verunex-local", "verunex-a", "verunex-b", "alpha", "foreign-a"],
  );
  assert.equal(found.total, 5);
  const verunex = found.families.find((family) => family.family === "verunex-*");
  assert.ok(verunex, "families summary present");
  assert.equal(verunex.count, 3);
  assert.deepEqual([...verunex.scopes].sort(), ["global", "project"]);
});

test("searchSkillCatalog ranks exact name over prefix over token match", () => {
  const catalog = [
    { name: "nightly-backup-job", description: "Runs scheduled nightly jobs." },
    { name: "backup-restore", description: "Restores archived copies." },
    { name: "backup", description: "Generic entry point." },
  ];
  const found = searchSkillCatalog(catalog, "backup");
  assert.deepEqual(
    found.results.map((entry) => entry.name),
    ["backup", "backup-restore", "nightly-backup-job"],
  );
});

test("searchSkillCatalog lets a rare IDF term outrank a common generic term", () => {
  const catalog = [
    { name: "common-handler", description: "widget orchestration for services" },
    ...Array.from({ length: 6 }, (_, i) => ({
      name: `filler-${i}`,
      description: "widget orchestration for services",
    })),
    { name: "rare-handler", description: "quixotic orchestration for services" },
  ];
  const found = searchSkillCatalog(catalog, "widget quixotic");
  assert.equal(found.results[0].name, "rare-handler");
  assert.ok(found.results.some((entry) => entry.name === "common-handler"));
});

test("searchSkillCatalog light stemming matches backups and ing/ed variants", () => {
  const catalog = [
    { name: "nightly", description: "nightly backups are verified" },
    { name: "restore-point", description: "create a backup before deploys" },
    { name: "harness", description: "testing harness for pipelines" },
    { name: "archive", description: "backing store for archives" },
  ];
  const names = (query) => searchSkillCatalog(catalog, query).results.map((entry) => entry.name);
  assert.ok(names("backup").includes("nightly"), "backups stems to backup");
  assert.ok(names("backups").includes("restore-point"), "query backups stems to backup");
  assert.ok(names("test").includes("harness"), "testing stems to test");
  assert.ok(names("backing").includes("archive"));
  assert.ok(names("backed").includes("archive"), "backed and backing share the stem back");
});

test("searchSkillCatalog prefers covering every query term and breaks ties toward project scope", () => {
  const coverage = searchSkillCatalog(
    [
      { name: "single", description: "alpha only here" },
      { name: "both", description: "alpha beta here" },
    ],
    "alpha beta",
  );
  assert.deepEqual(
    coverage.results.map((entry) => entry.name),
    ["both", "single"],
  );

  const scoped = searchSkillCatalog(
    [
      { name: "glob-one", description: "needle topic handling", scope: "global" },
      { name: "proj-one", description: "needle topic handling", scope: "project" },
    ],
    "needle",
  );
  assert.deepEqual(
    scoped.results.map((entry) => entry.name),
    ["proj-one", "glob-one"],
  );
});

function verunexFamilyCatalog() {
  return [
    {
      name: "verunex-realization-verification",
      description: "Realization verification workflow confirming implemented slices against acceptance criteria.",
    },
    {
      name: "verunex-postgres-verification",
      description: "Verification of database migrations with a disposable postgres instance.",
    },
    {
      name: "verunex-parallel-slice-implementation",
      description:
        "Parallel slice implementation with shared-file coordination across agents and disposable postgres checks.",
    },
    {
      name: "verunex-postgres-disposable-phase",
      description: "Phase workflow provisioning a disposable postgres database for implementation testing.",
    },
    ...Array.from({ length: 65 }, (_, i) => ({
      name: `verunex-family-${String(i).padStart(2, "0")}`,
      description: "Shared family helper for generic workflows and housekeeping.",
    })),
  ];
}

test("searchSkillCatalog prunes broad family noise and ranks distinctive multi-token coverage first", () => {
  const catalog = verunexFamilyCatalog();
  assert.equal(searchSkillCatalog(catalog, "verunex").total, catalog.length, "single-token search is unchanged");

  const found = searchSkillCatalog(catalog, "verunex realization verification");
  assert.equal(found.results[0].name, "verunex-realization-verification");
  const names = found.results.map((entry) => entry.name);
  assert.ok(names.includes("verunex-postgres-verification"));
  assert.ok(
    names.indexOf("verunex-realization-verification") < names.indexOf("verunex-postgres-verification"),
    "realization + verification outranks postgres + verification",
  );
  assert.ok(found.total < 10, `expected a tight result set, got ${found.total}`);
  assert.ok(!names.some((name) => name.startsWith("verunex-family-")), "single-token family noise is pruned");
});

test("searchSkillCatalog keeps multi-token family queries tight", () => {
  const catalog = verunexFamilyCatalog();
  const found = searchSkillCatalog(catalog, "verunex phase implementation parallel slice postgres disposable");
  assert.equal(found.results[0].name, "verunex-parallel-slice-implementation");
  assert.ok(found.total <= 5, `expected a tight result set, got ${found.total}`);
  assert.ok(
    !found.results.some((entry) => entry.name.startsWith("verunex-family-")),
    "family members matching only the shared prefix are pruned",
  );
  const names = found.results.map((entry) => entry.name);
  assert.ok(names.includes("verunex-postgres-disposable-phase"));
});

// 4. prepareCatalog compact -----------------------------------------------------------

test("prepareCatalog compact folds XML skills and returns every verified row with scope and family", (t) => {
  const { cwd, entries } = compactFixture(t);
  const base = [xmlBlock(entries)];
  const prepared = prepareCatalog(base, entries, true, { compact: true, cwd });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.diagnostics.foldedCount, 7);
  assert.equal(prepared.diagnostics.visibleCount, 6);
  const text = prepared.blocks[0];
  assert.match(
    text,
    /Skill catalog \(compact\): search all 13 verified skills with freehand_context action=skills and query=<keywords>\./,
  );
  assert.match(text, /^- proj-local$/m);
  assert.match(text, /^- team-managed$/m);
  assert.match(text, /^- alpha$/m);
  assert.doesNotMatch(text, /verunex-a/);
  assert.doesNotMatch(text, /foreign-one/);
  assert.doesNotMatch(text, /proj-local: /);
  assert.doesNotMatch(text, /\n\n/, "folded rows leave no blank lines");
  assert.match(
    text,
    /Grouped\/other-project skills \(search via freehand_context action=skills\): verunex-\* \(5\), foreign-\* \(2\)/,
  );
  assert.match(text, /Grouped[^\n]*\n<\/skills>/, "summary is not glued to the closing tag");

  const lines = innerLines(text);
  assert.match(lines[0], /^Skill catalog \(compact\):/);
  assert.match(lines.at(-1), /^Grouped\/other-project skills/);
  for (const line of lines.slice(1, -1))
    assert.match(line, /^- [A-Za-z0-9_.-]+$/, `visible line is a bare name: ${line}`);

  assert.equal(prepared.rows.length, 13, "folded skills stay in the catalog");
  const rows = byName(prepared.rows);
  assert.equal(rows.get("proj-local").scope, "project");
  assert.equal(rows.get("team-managed").scope, "project");
  assert.equal(rows.get("verunex-a").scope, "global");
  assert.equal(rows.get("verunex-a").family, "verunex-*");
  assert.equal(rows.get("foreign-one").scope, "foreign-project");
  assert.equal(rows.get("foreign-two").scope, "foreign-project");
});

test("prepareCatalog compact folds Markdown skills the same way", (t) => {
  const { cwd, entries } = compactFixture(t);
  const prepared = prepareCatalog([markdownBlock(entries)], entries, true, { compact: true, cwd });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.diagnostics.format, "markdown");
  const text = prepared.blocks[0];
  assert.match(text, /^# Skills & Rules$/m);
  assert.match(text, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.match(text, /^- proj-local$/m);
  assert.doesNotMatch(text, /verunex-a/);
  assert.doesNotMatch(text, /foreign-one/);
  assert.match(
    text,
    /Grouped\/other-project skills \(search via freehand_context action=skills\): verunex-\* \(5\), foreign-\* \(2\)/,
  );
  assert.equal(prepared.rows.length, 13);
});

test("prepareCatalog compact stays clean when the first hit is folded", (t) => {
  const root = temp(t);
  const entries = [
    row("foreign-first", {
      provider: "omp-managed",
      filePath: writeManagedSkill(root, "foreign-first", ["/work/other-project"]),
    }),
    row("proj-visible", { level: "project" }),
    row("alpha"),
  ];
  const prepared = prepareCatalog([xmlBlock(entries)], entries, true, { compact: true, cwd: "/work/alpha" });
  assert.equal(prepared.status, "prepared");
  const text = prepared.blocks[0];
  const lines = innerLines(text);
  assert.match(lines[0], /^Skill catalog \(compact\): search all 3 verified skills/);
  assert.doesNotMatch(text, /foreign-first/);
  assert.doesNotMatch(text, /\n\n/);
  assert.match(text, /^- proj-visible$/m);
  assert.match(lines.at(-1), /Grouped\/other-project skills .*other-projects \(1\)$/);
});

test("prepareCatalog compact stays clean when the last hit is folded", (t) => {
  const root = temp(t);
  const entries = [
    row("proj-visible", { level: "project" }),
    row("alpha"),
    row("foreign-last", {
      provider: "omp-managed",
      filePath: writeManagedSkill(root, "foreign-last", ["/work/other-project"]),
    }),
  ];
  const prepared = prepareCatalog([xmlBlock(entries)], entries, true, { compact: true, cwd: "/work/alpha" });
  assert.equal(prepared.status, "prepared");
  const text = prepared.blocks[0];
  assert.doesNotMatch(text, /foreign-last/);
  assert.doesNotMatch(text, /\n\n/);
  assert.match(
    text,
    /Grouped\/other-project skills \(search via freehand_context action=skills\): other-projects \(1\)\n<\/skills>/,
  );
  assert.doesNotMatch(text, /[^\n]Grouped/, "summary starts on its own line");
});

test("prepareCatalog compact leaves only the header and summary when every hit is folded", (t) => {
  const root = temp(t);
  const entries = ["foreign-one", "foreign-two", "foreign-three"].map((name) =>
    row(name, { provider: "omp-managed", filePath: writeManagedSkill(root, name, ["/work/other-project"]) }),
  );
  const prepared = prepareCatalog([xmlBlock(entries)], entries, true, { compact: true, cwd: "/work/alpha" });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.diagnostics.foldedCount, 3);
  assert.equal(prepared.diagnostics.visibleCount, 0);
  const text = prepared.blocks[0];
  assert.doesNotMatch(text, /\n- /);
  assert.doesNotMatch(text, /\n\n/);
  const lines = innerLines(text);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Skill catalog \(compact\): search all 3 verified skills/);
  assert.match(lines[1], /^Grouped\/other-project skills .*foreign-\* \(3\)$/);
  assert.equal(prepared.rows.length, 3);
  assert.ok(prepared.rows.every((entry) => entry.scope === "foreign-project"));
});

test("prepareCatalog compact fails open untouched when the search tool is unavailable", (t) => {
  const { cwd, entries } = compactFixture(t);
  const base = [xmlBlock(entries)];
  const prepared = prepareCatalog(base, entries, false, { compact: true, cwd });
  assert.equal(prepared.status, "search-tool-unavailable");
  assert.equal(prepared.blocks, base, "prompt blocks are returned untouched");
  assert.match(prepared.blocks[0], /- verunex-a: verunex-a with detailed setup/);
  assert.doesNotMatch(prepared.blocks[0], /Skill catalog|Grouped\/other-project/);
  assert.equal(prepared.rows.length, entries.length);
  assert.deepEqual(prepared.rows[0], { name: entries[0].name, description: entries[0].description });
});

test("prepareCatalog standard catalog mode remains plain name/description rows", (t) => {
  const { entries } = compactFixture(t);
  const prepared = prepareCatalog([xmlBlock(entries)], entries, true, { compact: false });
  assert.equal(prepared.status, "prepared");
  const text = prepared.blocks[0];
  assert.match(text, /Skill catalog: search the verified descriptions with freehand_context action=skills/);
  assert.doesNotMatch(text, /\(compact\)|Grouped\/other-project/);
  assert.match(text, /^- verunex-a$/m, "standard catalog keeps every skill visible by bare name");
  assert.match(text, /^- foreign-one$/m);
  assert.equal(prepared.rows.length, entries.length);
  assert.deepEqual(Object.keys(prepared.rows[0]).sort(), ["description", "name"]);
  assert.ok(prepared.rows.every((entry) => entry.scope === undefined && entry.family === undefined));
});

test("buildDescriptivePrompt with skills compact folds the stock listing and populates the full catalog", (t) => {
  const { cwd, entries } = compactFixture(t);
  const replaced = stockPrompt.replace(/- review:[^\n]*\n- test:[^\n]*\n/, `${skillLines(entries).join("\n")}\n`);
  assert.notEqual(replaced, stockPrompt);
  const result = buildDescriptivePrompt([replaced, projectContext, memoryContext, userInstructions, unknownContext], {
    transcriptPath: "F:/tmp/freehand-transcript.md",
    contextAccess: "both",
    meter: true,
    projectContext: true,
    skills: "compact",
    cwd,
    skillMeta: entries,
  });
  const text = result.blocks.join("\n");
  assert.match(text, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.match(
    text,
    /Grouped\/other-project skills \(search via freehand_context action=skills\): verunex-\* \(5\), foreign-\* \(2\)/,
  );
  assert.match(text, /^- proj-local$/m);
  assert.doesNotMatch(text, /verunex-a/);
  assert.doesNotMatch(text, /foreign-one/);
  assert.ok(result.report.keptSections.includes("skills"));
  assert.equal(result.catalog?.length, 13);
  const catalog = byName(result.catalog ?? []);
  assert.equal(catalog.get("verunex-a").scope, "global");
  assert.equal(catalog.get("verunex-a").family, "verunex-*");
  assert.equal(catalog.get("foreign-one").scope, "foreign-project");
  assert.equal(catalog.get("team-managed").scope, "project");
});

// 5. Prompt cache ---------------------------------------------------------------------

test("prepareCached hits in compact mode, misses on cwd change and on managed file changes", (t) => {
  const { cwd, entries } = compactFixture(t);
  const base = [xmlBlock(entries)];
  const state = { promptMode: "minimal", skillMode: "compact" };
  let computes = 0;
  const go = (forCwd) =>
    prepareCached(
      state,
      base,
      entries,
      () => {
        computes++;
        const prepared = prepareCatalog(base, entries, true, { compact: true, cwd: forCwd });
        return {
          prepared,
          tactics: prepareSelectedTactics(prepared.blocks, state.promptMode),
          report: {},
        };
      },
      forCwd,
    );

  const first = go(cwd);
  assert.equal(computes, 1);
  assert.equal(state.perf.promptMisses, 1);
  const second = go(cwd);
  assert.equal(computes, 1, "identical cwd and skills hit the cache");
  assert.equal(state.perf.promptHits, 1);
  assert.deepEqual(second.prepared.blocks, first.prepared.blocks);

  go(`${cwd}-other`);
  assert.equal(computes, 2, "a cwd change misses");
  go(cwd);
  assert.equal(computes, 3, "returning to the first cwd misses against the single-entry cache");
  go(cwd);
  assert.equal(computes, 3);

  const managed = entries.find((entry) => entry.name === "team-managed");
  assert.ok(managed?.filePath);
  fs.appendFileSync(managed.filePath, "\n<!-- a size and mtime change -->\n");
  const later = new Date(Date.now() + 120_000);
  fs.utimesSync(managed.filePath, later, later);
  go(cwd);
  assert.equal(computes, 4, "a managed skill file change misses via its fingerprint");
  assert.equal(state.perf.promptMisses, 4);
  assert.equal(state.perf.promptHits, 2);
});

test("promptCacheKey separates compact cwd values while identical keys compare equal", (t) => {
  const { cwd, entries } = compactFixture(t);
  const base = [xmlBlock(entries)];
  const a = promptCacheKey(base, entries, "minimal", "compact", true, cwd);
  const b = promptCacheKey(base, entries, "minimal", "compact", true, cwd);
  const other = promptCacheKey(base, entries, "minimal", "compact", true, `${cwd}-other`);
  assert.ok(a && b && other);
  assert.equal(samePromptKey(a, b), true);
  assert.equal(samePromptKey(a, other), false);
  const managed = entries.find((entry) => entry.name === "team-managed");
  assert.ok(skillCacheFingerprint(managed).endsWith(`:${fs.statSync(managed.filePath).size}`));
});

// 6. End-to-end host ------------------------------------------------------------------

test("host compact mode folds the prompt, keeps folded skills searchable, and switches cleanly", async (t) => {
  const h = await host(t, {
    config: { customPresets: "mini=native+promptMode:minimal+skillMode:compact", agents: "main=mini" },
  });
  const elsewhere = temp(t);
  const entries = [
    row("proj-local", { baseDir: path.join(h.dir, "skills", "proj-local") }),
    row("team-managed", {
      provider: "omp-managed",
      filePath: writeManagedSkill(elsewhere, "team-managed", [h.dir]),
    }),
    row("verunex-a"),
    row("verunex-b"),
    row("verunex-c", { description: `${desc("verunex-c")} Tracks quokka migrations across regions.` }),
    row("verunex-d"),
    row("verunex-e"),
    row("foreign-one", {
      provider: "omp-managed",
      filePath: writeManagedSkill(elsewhere, "foreign-one", ["/work/other-project"]),
    }),
    row("foreign-two", {
      provider: "omp-managed",
      filePath: writeManagedSkill(elsewhere, "foreign-two", ["/work/other-project"]),
    }),
    row("alpha"),
    row("beta"),
    row("gamma"),
    row("delta"),
  ];
  h.ctx.skills = entries;
  const block = xmlBlock(entries);
  const prompt = async () => (await h.prep([block])).systemPrompt.join("\n");

  const compact = await prompt();
  assert.match(compact, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.match(compact, /^- proj-local$/m);
  assert.match(compact, /^- team-managed$/m);
  assert.match(
    compact,
    /Grouped\/other-project skills \(search via freehand_context action=skills\): verunex-\* \(5\), foreign-\* \(2\)/,
  );
  assert.doesNotMatch(compact, /verunex-a/);
  assert.doesNotMatch(compact, /foreign-one/);
  assert.match(compact, /Grouped[^\n]*\n<\/skills>/);

  const family = j(await h.execute({ action: "skills", query: "verunex" }));
  assert.equal(family.total, 5, "folded family members remain searchable");
  assert.deepEqual(family.results.map((entry) => entry.name).sort(), [
    "verunex-a",
    "verunex-b",
    "verunex-c",
    "verunex-d",
    "verunex-e",
  ]);
  const foreign = j(await h.execute({ action: "skills", query: "foreign-two" }));
  assert.equal(foreign.results[0].name, "foreign-two");
  const rare = j(await h.execute({ action: "skills", query: "quokka" }));
  assert.equal(rare.results[0].name, "verunex-c");

  assert.match(await h.run("skills catalog"), /Freehand skills: catalog\. Applies at next user prompt\./);
  const catalog = await prompt();
  assert.match(catalog, /Skill catalog: search the verified descriptions/);
  assert.doesNotMatch(catalog, /Grouped\/other-project skills/);
  assert.match(catalog, /^- verunex-a$/m);

  assert.match(await h.run("skills compact"), /Freehand skills: compact\. Applies at next user prompt\./);
  const compactAgain = await prompt();
  assert.match(compactAgain, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.doesNotMatch(compactAgain, /verunex-a/);
  assert.match(await h.run("skills status"), /Freehand skills: compact\./);
});

test("Option 3 + native: OMP skillful=false never strands skills, full compacts when search is open, off stays searchable", async (t) => {
  const cwd = "/work/alpha";
  const entries = [
    {
      name: "local-build",
      description: "Builds the alpha project.",
      filePath: `${cwd}/.omp/skills/local-build/SKILL.md`,
    },
    { name: "review", description: "Reviews code changes for correctness and maintainability." },
    ...["a", "b", "c", "d", "e"].map((s) => ({
      name: `verunex-${s}`,
      description: `Verunex workflow ${s} with quokka token.`,
      source: "managed",
    })),
    ...["1", "2", "3", "4", "5", "6"].map((n) => ({
      name: `extra-${n}`,
      description: `Standalone helper skill number ${n}.`,
    })),
  ];
  const baseWithSkills = [xmlBlock(entries)];
  const baseWithoutSkills = ["You are omp's coding assistant."];

  const h = await host(t, {
    config: { customPresets: "mini=native+promptMode:minimal+skillMode:full", agents: "main=mini" },
    cwd,
  });
  h.ctx.skills = entries;

  // 1. skillMode=full + search open (toolVisible=true): Option 3 compacts instead of duplicating full descriptions.
  const fullOpen = (await h.prep(baseWithSkills)).systemPrompt.join("\n");
  assert.match(fullOpen, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.doesNotMatch(fullOpen, /Builds the alpha project\./);
  assert.doesNotMatch(fullOpen, /verunex-a/);
  assert.equal(j(await h.execute({ action: "skills", query: "verunex" })).total, 5);

  // 2. Same mode when OMP had skillful=false (no <skills> block in base): synthesizes compact index + full search.
  const fullOpenNoSection = (await h.prep(baseWithoutSkills)).systemPrompt.join("\n");
  assert.match(fullOpenNoSection, /Skill catalog \(compact\): search all 13 verified skills/);
  assert.equal(j(await h.execute({ action: "skills", query: "quokka" })).total, 5);

  // 3. Switching to file-only (search closed): full restores full descriptions even if OMP omitted <skills>.
  await h.run("access file");
  const fullClosedNoSection = (await h.prep(baseWithoutSkills)).systemPrompt.join("\n");
  assert.match(fullClosedNoSection, /Builds the alpha project\./);
  assert.match(fullClosedNoSection, /verunex-a: Verunex workflow a/);

  // 4. compact with search closed + OMP skillful=false: fails open to full descriptions (skills never vanish).
  await h.run("skills compact");
  const compactClosedNoSection = (await h.prep(baseWithoutSkills)).systemPrompt.join("\n");
  assert.match(compactClosedNoSection, /Builds the alpha project\./);
  assert.doesNotMatch(compactClosedNoSection, /freehand_context action=skills/);

  // 5. off with search open: strips <skills> from prompt (0 lines) while keeping action=skills searchable.
  await h.run("access tool");
  await h.run("skills off");
  const offOpen = (await h.prep(baseWithSkills)).systemPrompt.join("\n");
  assert.doesNotMatch(offOpen, /<skills>|local-build|verunex-a|Builds the alpha project/);
  const offFound = j(await h.execute({ action: "skills", query: "quokka" }));
  assert.equal(offFound.total, 5, "off keeps action=skills searchable when freehand_context is open");

  // 6. native leaves OMP's own prompt untouched (keeps <skills> when OMP emits it; omits when OMP omits it).
  await h.run("skills native");
  const nativeWith = (await h.prep(baseWithSkills)).systemPrompt.join("\n");
  assert.match(nativeWith, /Builds the alpha project\./);
  const nativeWithout = (await h.prep(baseWithoutSkills)).systemPrompt.join("\n");
  assert.doesNotMatch(nativeWithout, /<skills>|local-build/);
  assert.match(await h.run("skills status"), /Freehand skills: native\./);
});
