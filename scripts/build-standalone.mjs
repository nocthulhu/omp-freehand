// A deterministic one-file build, no dependencies or external bundler.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const modules=['settings','compat','perf','ui','common','context','resources','capabilities','prompt','interventions','core'];
const preamble=`import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, lstatSync, unlinkSync, rmdirSync, mkdirSync, renameSync, readdirSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, isAbsolute, dirname, basename } from "node:path";
import { execFile } from "node:child_process";
`;
const out=process.argv[2]?path.resolve(process.argv[2]):path.join(root,'dist','omp-freehand-v40.ts');
const source=preamble+'\n'+modules.map(n=>`// ---- ${n}.ts ----\n`+fs.readFileSync(path.join(root,'src',n+'.ts'),'utf8').replace(/^import[^\n]*\n/gm,'').replace(/^export (?!default )/gm,'')).join('\n');
fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,source);console.log(out);
