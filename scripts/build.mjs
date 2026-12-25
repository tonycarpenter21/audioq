#!/usr/bin/env node
/**
 * Builds dist/esm (ES modules), dist/cjs (CommonJS) and dist/types (declarations).
 * Each module folder gets a package.json declaring its module type so Node loads it correctly,
 * and repeating `sideEffects: false`: esbuild reads that flag from the package.json nearest to
 * the file, which is this one.
 * TypeScript reads a .d.ts file as ESM or CommonJS by the package.json nearest to it, so ESM
 * consumers need declarations inside dist/esm. Each entry point gets one there that re-exports
 * the declarations in dist/types: a second copy would declare every type twice, and a queue
 * typed through `import` would not be accepted where one typed through `require` is expected.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mangleDist } from './mangle.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

rmSync(dist, { force: true, recursive: true });
for (const project of ['tsconfig.esm.json', 'tsconfig.cjs.json', 'tsconfig.types.json']) {
  execFileSync(process.execPath, [tsc, '-p', join(root, project)], { stdio: 'inherit' });
}
for (const [folder, type] of [
  ['esm', 'module'],
  ['cjs', 'commonjs']
]) {
  mkdirSync(join(dist, folder), { recursive: true });
  writeFileSync(
    join(dist, folder, 'package.json'),
    `${JSON.stringify({ sideEffects: false, type }, null, 2)}\n`
  );
}
const { names, prunedDeclarations } = await mangleDist();
const { exports: entryPoints } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const subpath of Object.keys(entryPoints).filter((key) => key !== './package.json')) {
  const file = subpath === '.' ? 'index' : subpath.replace('./', '');
  writeFileSync(join(dist, 'esm', `${file}.d.ts`), `export * from '../types/${file}.js';\n`);
}
console.log(
  `Built dist/esm (its declarations re-export dist/types), dist/cjs and dist/types ` +
    `(${names.length} internal names shortened, ` +
    `${prunedDeclarations.length} internal declaration files dropped)`
);
