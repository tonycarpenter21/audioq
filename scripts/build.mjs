#!/usr/bin/env node
/**
 * Builds dist/esm (ES modules), dist/cjs (CommonJS) and dist/types (declarations).
 * Each module folder gets a package.json declaring its module type so Node loads it correctly.
 * The declarations are also copied into dist/esm: TypeScript reads a .d.ts file as ESM or
 * CommonJS by the package.json nearest to it, so ESM consumers need their own copy.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  writeFileSync(join(dist, folder, 'package.json'), `${JSON.stringify({ type }, null, 2)}\n`);
}
const { names, prunedDeclarations } = await mangleDist();
for (const file of readdirSync(join(dist, 'types')).filter((name) => name.endsWith('.d.ts'))) {
  copyFileSync(join(dist, 'types', file), join(dist, 'esm', file));
}
console.log(
  `Built dist/esm (with its declarations), dist/cjs and dist/types (${names.length} internal names shortened, ` +
    `${prunedDeclarations.length} internal declaration files dropped)`
);
