// A deterministic one-file build, no dependencies or external bundler.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
// Dependency order: every module's top-level declarations precede its users.
const modules=['setting-docs','settings','compat','perf','ui','common','context','transcript','resources','capabilities','prompt','interventions','native','core'];
const sources=modules.map(name=>({name,source:fs.readFileSync(path.join(root,'src',`${name}.ts`),'utf8')}));
// The bundle strips each module's static imports, so re-declare the node:
// builtins they use in one shared preamble. Derive them from the sources so a
// new builtin import cannot be forgotten (e.g. rmSync, chmodSync). The entry
// (index.ts) is appended last with its static `@oh-my-pi/...` host imports kept:
// OMP maps those to its live modules, while a dynamic import() is not mapped.
const builtins=new Map();
for(const {source} of sources){
  for(const match of source.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["'](node:[^"']+)["'];?\s*$/gm)){
    const names=match[1].split(',').map(name=>name.trim()).filter(Boolean);
    const set=builtins.get(match[2])??new Set();
    for(const name of names)set.add(name);
    builtins.set(match[2],set);
  }
}
const preamble=[...builtins].map(([specifier,names])=>`import { ${[...names].join(', ')} } from ${JSON.stringify(specifier)};`).join('\n')+'\n';
const out=process.argv[2]?path.resolve(process.argv[2]):path.join(root,'dist','omp-freehand-v40.ts');
const body=sources.map(({name,source})=>`// ---- ${name}.ts ----\n`+source.replace(/^import[^\n]*\n/gm,'').replace(/^export default /gm,name==='core'?'':'export default ').replace(/^export (?!default )/gm,'')).join('\n');
// Entry: drop only its relative imports (now inlined); keep host and type imports.
const entry=fs.readFileSync(path.join(root,'src','index.ts'),'utf8').replace(/^import[^;]*?from\s+["']\.\/[^"']+["'];\s*\n/gm,'');
const source=preamble+'\n'+body+'\n// ---- index.ts ----\n'+entry;
fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,source);console.log(out);
