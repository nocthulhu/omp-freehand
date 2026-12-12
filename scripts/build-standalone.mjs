// A deterministic one-file build, no dependencies or external bundler.
// Modules are discovered by following relative imports from the entry;
// emission is dependency-first so every module's top-level declarations
// precede its users in the inlined bundle.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// One static import or re-export statement, possibly spanning lines.
// Groups: 1 = side-effect import specifier, 2 = import-type keyword,
// 3 = import specifier, 4 = export-type keyword, 5 = re-export specifier.
// The import form may not cross a semicolon and the re-export form must
// start with `{...}` or `*`, so a match can never swallow a neighbouring
// statement (e.g. an `export type` alias above a later import).
const STATEMENT_RE =
  /^(?:import\s+["']([^"']+)["']|import\s+(type\s+)?[^;]*?\bfrom\s+["']([^"']+)["']|export\s+(type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s+from\s+["']([^"']+)["'])[ \t]*;?/gm;
function rel(file, base) {
  return path.relative(base, file).replace(/\\/g, "/");
}

function resolveLocal(spec, fromFile, srcDir) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, path.join(base, "index.ts")];
  for (const candidate of candidates) {
    let isFile = false;
    try {
      isFile = fs.statSync(candidate).isFile();
    } catch {
      /* try the next candidate */
    }
    if (!isFile) continue;
    if (rel(candidate, srcDir).startsWith("../"))
      throw new Error(
        `build-standalone: "${spec}" imported from ${rel(fromFile, srcDir)} resolves outside the source tree (${rel(candidate, root)}); the inlining build only bundles files under ${rel(srcDir, root)}/`,
      );
    return candidate;
  }
  throw new Error(
    `build-standalone: cannot resolve "${spec}" imported from ${rel(fromFile, srcDir)} (tried ${rel(base, srcDir)}, ${rel(`${base}.ts`, srcDir)}, ${rel(path.join(base, "index.ts"), srcDir)})`,
  );
}

// Value dependencies of one module: relative specifiers from non-type
// import/export statements, in source order, de-duplicated. Type-only
// imports are erased by the bundle and must not count as edges (a
// type-only cycle is harmless once erased).
function localDeps(file, srcDir, read) {
  const deps = [],
    seen = new Set();
  for (const match of read(file).matchAll(STATEMENT_RE)) {
    const spec = match[3] ?? match[5] ?? match[1];
    const typeOnly = match[2] !== undefined || match[4] !== undefined;
    if (typeOnly || !(spec.startsWith("./") || spec.startsWith("../"))) continue;
    const resolved = resolveLocal(spec, file, srcDir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      deps.push(resolved);
    }
  }
  return deps;
}

// Dependency-first order via DFS post-order from the entry's dependencies.
// The entry itself is appended last by the caller, so it is not emitted here.
function discoverModules(entry) {
  const entryFile = path.resolve(entry);
  const srcDir = path.dirname(entryFile);
  const cache = new Map();
  const read = (file) => {
    if (!cache.has(file)) {
      try {
        cache.set(file, fs.readFileSync(file, "utf8"));
      } catch {
        throw new Error(`build-standalone: cannot read ${rel(file, root)}`);
      }
    }
    return cache.get(file);
  };
  const order = [],
    state = new Map(),
    stack = [];
  const visit = (file) => {
    if (file === entryFile) return;
    const current = state.get(file);
    if (current === "done") return;
    if (current === "visiting") {
      const cycle = [...stack.slice(stack.indexOf(file)), file].map((f) => rel(f, srcDir));
      throw new Error(
        `build-standalone: import cycle cannot be inlined (every module must precede its users): ${cycle.join(" -> ")}. Break the cycle or make one direction type-only.`,
      );
    }
    state.set(file, "visiting");
    stack.push(file);
    for (const dep of localDeps(file, srcDir, read)) visit(dep);
    stack.pop();
    state.set(file, "done");
    order.push(file);
  };
  for (const dep of localDeps(entryFile, srcDir, read)) visit(dep);
  return { order, srcDir, read };
}

export function buildStandalone(out, entry = path.join(root, "src", "index.ts")) {
  const { order, srcDir, read } = discoverModules(entry);
  const sources = order.map((file) => ({ name: rel(file, srcDir), source: read(file) }));
  // The bundle strips each module's static imports, so re-declare the node:
  // builtins they use in one shared preamble. Derive them from the sources so a
  // new builtin import cannot be forgotten (e.g. rmSync, chmodSync). The entry
  // (index.ts) is appended last with its static `@oh-my-pi/...` host imports kept:
  // OMP maps those to its live modules, while a dynamic import() is not mapped.
  const builtins = new Map();
  for (const { source } of sources) {
    for (const match of source.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["'](node:[^"']+)["'];?\s*$/gm)) {
      const names = match[1]
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      const set = builtins.get(match[2]) ?? new Set();
      for (const name of names) set.add(name);
      builtins.set(match[2], set);
    }
  }
  const preamble =
    [...builtins]
      .map(([specifier, names]) => `import { ${[...names].join(", ")} } from ${JSON.stringify(specifier)};`)
      .join("\n") + "\n";
  const target = out ? path.resolve(out) : path.join(root, "dist", "omp-freehand.ts");
  const body = sources
    .map(
      ({ name, source }) =>
        `// ---- ${name} ----\n` +
        source
          .replace(
            /^import\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?)\s+from\s+["'][^"']+["'];?[^\S\n]*\r?\n/gm,
            "",
          )
          .replace(/^import\s+["'][^"']+["'];?[^\S\n]*\r?\n/gm, "")
          .replace(/^export\s+(?:type\s+)?\{[^}]*\}(?:\s+from\s+["'][^"']+["'])?;?[^\S\n]*\r?\n/gm, "")
          .replace(/^export default /gm, "")
          .replace(/^export (?!default )/gm, ""),
    )
    .join("\n");
  // Entry: drop only its relative imports (now inlined); keep host and type imports.
  const entrySource = read(path.resolve(entry)).replace(
    /^import[^;]*?from\s+["'](?:\.\/|\.\.\/)[^"']+["'];\s*\n/gm,
    "",
  );
  const source = preamble + "\n" + body + "\n// ---- index.ts ----\n" + entrySource;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
  return target;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(buildStandalone(process.argv[2]));
}
