/**
 * Gates about what gets published: metadata, lockfile, exports, SSR safety, size, tarball, API.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import semver from 'semver';
import { API_SNAPSHOT_PATH, ENTRY_POINTS, readPublicApi, readPublishedApi } from '../api.mjs';
import { validationConfig } from '../config.mjs';
import {
  abs,
  exists,
  fail,
  lastLines,
  listFiles,
  packageJson,
  pass,
  read,
  readJson,
  runCommand
} from '../lib.mjs';

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Runs a snippet in a fresh Node process with no DOM and returns its JSON output. */
const runInNode = async (code) => {
  const result = await runCommand(process.execPath, ['--input-type=module', '-e', code]);
  if (result.code !== 0) return { error: result.output };
  try {
    return { value: JSON.parse(lastLines(result.output, 1)[0] ?? '') };
  } catch {
    return { error: result.output };
  }
};

/** Package entry points other than ./package.json, e.g. ['.', './queue']. */
const entryPoints = (pkg) =>
  Object.entries(pkg.exports ?? {}).filter(([subpath]) => subpath !== './package.json');

/**
 * Node code that loads one built entry point (`index` or `queue`) as `cjs` and `esm`, and records
 * the globals the import added as `added`: string and symbol keys alike (shared-state.ts keeps
 * its values under symbols).
 */
const importBoth = (file = 'index') => `
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(pathToFileURL(abs('package.json')).href)});
const before = new Set(Reflect.ownKeys(globalThis));
const cjs = require(${JSON.stringify(abs(`dist/cjs/${file}.js`))});
const esm = await import(${JSON.stringify(pathToFileURL(abs(`dist/esm/${file}.js`)).href)});
const added = Reflect.ownKeys(globalThis).filter((key) => !before.has(key)).map(String);
`;

/**
 * Node code that uses each piece of shared state (default queue, kept listeners, preload memory)
 * after the global object stopped taking properties, as in a hardened realm. Any throw fails it.
 */
const SEALED_GLOBAL = `
const esm = await import(${JSON.stringify(pathToFileURL(abs('dist/esm/index.js')).href)});
const onQueue = await import(${JSON.stringify(pathToFileURL(abs('dist/esm/queue.js')).href)});
Object.preventExtensions(globalThis);
const queue = onQueue.createAudioQueue({ logger: null });
onQueue.onAudioStart(queue, 0, () => undefined);
onQueue.offAudioStart(queue, 0);
esm.createChannelStore(0, queue).subscribe(() => undefined)();
onQueue.destroyAllChannels(queue);
console.log(JSON.stringify({
  preloaded: esm.isAudioPreloaded('/a.mp3', queue),
  sameDefaultQueue: esm.getDefaultAudioQueue() === esm.getDefaultAudioQueue(),
  maxChannels: esm.getQueueConfig().maxChannels
}));`;

export const packageGates = [
  {
    category: 'package',
    description:
      'npm audit finds no known vulnerabilities in any dependency (dev tools included). ' +
      'Warns instead of failing when the registry cannot be reached.',
    id: 'dependency-audit',
    run: async () => {
      const result = await runCommand('npm', ['audit', '--json'], { timeoutMs: 60_000 });
      if (result.timedOut) {
        return { output: result.output, status: 'warn', summary: 'npm audit timed out (offline?)' };
      }
      let report;
      try {
        report = JSON.parse(result.output.slice(result.output.indexOf('{')));
      } catch {
        return {
          status: 'warn',
          summary: 'npm audit unavailable (offline?)',
          output: result.output
        };
      }
      if (report.error) {
        return {
          output: result.output,
          status: 'warn',
          summary: `npm audit unavailable: ${report.error.code ?? 'error'}`
        };
      }
      const counts = report.metadata?.vulnerabilities ?? {};
      const total = counts.total ?? 0;
      if (total === 0) return pass('0 known vulnerabilities', { output: result.output });
      const problems = Object.values(report.vulnerabilities ?? {}).map(
        (v) =>
          `${v.name} (${v.severity}${v.isDirect ? ', direct' : ''}): ${v.via.map((x) => (typeof x === 'string' ? x : x.title)).join('; ')}`
      );
      return fail(`${total} known vulnerabilities`, problems, { output: result.output });
    },
    title: 'Dependency audit'
  },
  {
    category: 'package',
    description: 'package.json has the fields consumers and registries need, with sane values.',
    id: 'package-metadata',
    run: async () => {
      const pkg = packageJson();
      const problems = [];
      const need = (condition, message) => condition || problems.push(message);
      need(pkg.name === 'audioq', 'name must be "audioq"');
      need(SEMVER.test(pkg.version ?? ''), `version "${pkg.version}" is not semver`);
      need((pkg.description ?? '').length >= 20, 'description is missing or too short');
      need(pkg.license === 'MIT', 'license must be MIT');
      need(typeof pkg.repository?.url === 'string', 'repository.url is missing');
      need((pkg.keywords ?? []).length >= 3, 'need at least 3 keywords');
      need(pkg.sideEffects === false, 'sideEffects must be false (enables tree-shaking)');
      need(pkg.engines?.node !== undefined, 'engines.node is missing');
      need(Array.isArray(pkg.files) && pkg.files.includes('dist'), 'files must include dist');
      need(pkg.exports?.['.'] !== undefined, 'exports["."] is missing');
      need(pkg.exports?.['./queue'] !== undefined, 'exports["./queue"] is missing');
      for (const [subpath, target] of entryPoints(pkg)) {
        const file = subpath === '.' ? 'index' : subpath.replace('./', '');
        // Each condition has its own declaration file: TypeScript reads a .d.ts as ESM or CommonJS
        // by the nearest package.json, so ESM types must sit in dist/esm ("type": "module").
        const expected = {
          import: { default: `./dist/esm/${file}.js`, types: `./dist/esm/${file}.d.ts` },
          require: { default: `./dist/cjs/${file}.js`, types: `./dist/types/${file}.d.ts` }
        };
        for (const [condition, paths] of Object.entries(expected)) {
          const actual = target[condition];
          need(
            actual !== undefined && Object.keys(actual)[0] === 'types',
            `exports["${subpath}"].${condition} needs "types" first`
          );
          need(
            actual?.types === paths.types && actual?.default === paths.default,
            `exports["${subpath}"].${condition} must be ${JSON.stringify(paths)}`
          );
        }
        // Tools that ignore exports (Jest 27, webpack 4, TypeScript moduleResolution "node")
        // resolve a subpath through a folder with its own package.json.
        if (subpath === '.') continue;
        const stub = `${file}/package.json`;
        const legacy = exists(stub) ? readJson(stub) : {};
        need(
          legacy.main === `../dist/cjs/${file}.js` &&
            legacy.module === `../dist/esm/${file}.js` &&
            legacy.types === `../dist/types/${file}.d.ts`,
          `${stub} must point main, module and types at the ${subpath} build`
        );
        need((pkg.files ?? []).includes(file), `files must include ${file}`);
      }
      const version = /export const VERSION = '([^']+)'/.exec(
        readFileSync(abs('src/shared-state.ts'), 'utf8')
      )?.[1];
      need(version === pkg.version, `src/shared-state.ts VERSION must be "${pkg.version}"`);
      need(pkg.scripts?.['validate:all'] !== undefined, 'scripts["validate:all"] is missing');
      return problems.length === 0
        ? pass('package.json metadata is complete')
        : fail('package.json problems', problems);
    },
    title: 'Package metadata'
  },
  {
    category: 'package',
    description:
      'Every installed package (the dev dependencies and everything they bring in, read from ' +
      'package-lock.json) runs on the oldest version of each Node line supported for ' +
      'development (devEngines.runtime in package.json, which CI tests), so the tooling works ' +
      'wherever CI and contributors run it.',
    id: 'dev-tool-engines',
    run: async () => {
      const pkg = packageJson();
      const supported = new semver.Range(pkg.devEngines.runtime.version);
      // The oldest version of each supported line, e.g. 20.19.0, 22.13.0 and 24.0.0.
      const oldest = supported.set.map((comparators) =>
        semver.minVersion(comparators.map((comparator) => comparator.value).join(' '))
      );
      const direct = new Set(Object.keys(pkg.devDependencies ?? {}));
      const installed = exists('package-lock.json') ? readJson('package-lock.json').packages : {};
      const problems = [];
      let checked = 0;
      for (const [path, entry] of Object.entries(installed ?? {})) {
        const required = entry.engines?.node;
        if (path === '' || typeof required !== 'string') continue;
        checked++;
        const tooOld = oldest.filter((version) => !semver.satisfies(version, required));
        if (tooOld.length === 0) continue;
        const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const origin = direct.has(name) ? '' : ' (brought in by another package: npm explain)';
        problems.push(
          `${name}@${entry.version}${origin} needs Node ${required}, but development supports ` +
            tooOld.join(', ')
        );
      }
      return problems.length === 0
        ? pass(
            `All ${checked} installed packages that name a Node range run on ${oldest.join(', ')}`
          )
        : fail('Installed packages that need a newer Node than development supports', problems);
    },
    title: 'Dev tools run on supported Node versions'
  },
  {
    category: 'package',
    description: 'package-lock.json matches package.json (name, version and dev dependencies).',
    id: 'lockfile-sync',
    run: async () => {
      if (!exists('package-lock.json'))
        return fail('package-lock.json is missing', ['Run: npm install']);
      const pkg = packageJson();
      const lock = readJson('package-lock.json');
      const rootEntry = lock.packages?.[''] ?? {};
      const problems = [];
      if (lock.name !== pkg.name) problems.push(`lockfile name ${lock.name} != ${pkg.name}`);
      if (lock.version !== pkg.version)
        problems.push(`lockfile version ${lock.version} != ${pkg.version}`);
      if (
        JSON.stringify(rootEntry.devDependencies ?? {}) !==
        JSON.stringify(pkg.devDependencies ?? {})
      ) {
        problems.push('lockfile devDependencies differ from package.json (run: npm install)');
      }
      if (rootEntry.dependencies && Object.keys(rootEntry.dependencies).length > 0) {
        problems.push('lockfile lists runtime dependencies');
      }
      return problems.length === 0
        ? pass('Lockfile matches package.json')
        : fail('Lockfile out of sync', problems);
    },
    title: 'Lockfile in sync'
  },
  {
    category: 'package',
    dependsOn: ['build'],
    description:
      'Every path in main/module/types/exports exists, both module formats load in plain Node, ' +
      'export the same names, and the type declarations cover them. Each built folder declares ' +
      'its module type and sideEffects: false, and the ESM declarations re-export the CommonJS ones.',
    id: 'package-exports',
    run: async () => {
      const pkg = packageJson();
      const problems = [];
      const targets = [
        pkg.main,
        pkg.module,
        pkg.types,
        ...entryPoints(pkg).flatMap(([, target]) =>
          Object.values(target).flatMap((paths) => Object.values(paths))
        )
      ];
      for (const target of targets) {
        if (typeof target === 'string' && !exists(target))
          problems.push(`${target} does not exist`);
      }
      for (const [folder, type] of [
        ['esm', 'module'],
        ['cjs', 'commonjs']
      ]) {
        const marker = `dist/${folder}/package.json`;
        const nested = exists(marker) ? readJson(marker) : {};
        if (nested.type !== type) problems.push(`${marker} must declare "type": "${type}"`);
        // esbuild reads the flag from the package.json nearest to the file, which is this one.
        if (nested.sideEffects !== false)
          problems.push(`${marker} must repeat "sideEffects": false`);
      }
      // One set of declarations: a second copy would make the same type two unrelated types.
      for (const [subpath] of entryPoints(pkg)) {
        const file = subpath === '.' ? 'index' : subpath.replace('./', '');
        const wrapper = `dist/esm/${file}.d.ts`;
        const expected = `export * from '../types/${file}.js';`;
        if (exists(wrapper) && read(wrapper).trim() !== expected) {
          problems.push(`${wrapper} must be exactly: ${expected}`);
        }
      }
      let count = 0;
      for (const [specifier, source] of Object.entries(ENTRY_POINTS)) {
        const file = specifier === 'audioq' ? 'index' : specifier.replace('audioq/', '');
        const { error, value } = await runInNode(
          `${importBoth(file)} console.log(JSON.stringify({ cjs: Object.keys(cjs).sort(), esm: Object.keys(esm).filter((k) => k !== 'default').sort() }));`
        );
        if (error)
          return fail(`${specifier} failed to load`, [...problems, ...lastLines(error, 20)]);
        const missingInCjs = value.esm.filter((name) => !value.cjs.includes(name));
        const missingInEsm = value.cjs.filter((name) => !value.esm.includes(name));
        if (missingInCjs.length)
          problems.push(`${specifier}: missing from CJS: ${missingInCjs.join(', ')}`);
        if (missingInEsm.length)
          problems.push(`${specifier}: missing from ESM: ${missingInEsm.join(', ')}`);
        const declared = new Set(Object.keys(readPublicApi(source)));
        const undeclared = value.esm.filter((name) => !declared.has(name));
        if (undeclared.length)
          problems.push(`${specifier}: runtime exports without types: ${undeclared.join(', ')}`);
        count += value.esm.length;
      }
      // Resolve each specifier by name, as a consumer does: through the exports map (Node resolves
      // a package's own name from inside it). A map pointing at the wrong file fails here.
      const resolved = await runInNode(`
        import { createRequire } from 'node:module';
        const require = createRequire(${JSON.stringify(pathToFileURL(abs('package.json')).href)});
        const esm = await import('audioq');
        const cjs = require('audioq');
        console.log(JSON.stringify({
          import: [import.meta.resolve('audioq'), import.meta.resolve('audioq/queue')],
          require: [require.resolve('audioq'), require.resolve('audioq/queue')],
          sharedDefaultQueue: esm.getDefaultAudioQueue() === cjs.getDefaultAudioQueue()
        }));`);
      if (resolved.error)
        return fail('audioq failed to load by name', lastLines(resolved.error, 20));
      const expectedImport = ['index', 'queue'].map(
        (f) => pathToFileURL(abs(`dist/esm/${f}.js`)).href
      );
      const expectedRequire = ['index', 'queue'].map((f) => abs(`dist/cjs/${f}.js`));
      if (JSON.stringify(resolved.value.import) !== JSON.stringify(expectedImport)) {
        problems.push(`import resolves to ${resolved.value.import.join(', ')}`);
      }
      if (JSON.stringify(resolved.value.require) !== JSON.stringify(expectedRequire)) {
        problems.push(`require resolves to ${resolved.value.require.join(', ')}`);
      }
      if (!resolved.value.sharedDefaultQueue) {
        problems.push('the ESM and CommonJS builds have different default queues');
      }
      return problems.length === 0
        ? pass(`${count} runtime exports identical in ESM and CJS, all typed, resolved by name`)
        : fail('Package entry points are inconsistent', problems);
    },
    title: 'Package entry points'
  },
  {
    category: 'package',
    dependsOn: ['build'],
    description:
      'Importing the built package in Node (no DOM) succeeds, adds no globals (string or symbol ' +
      'keys), and the API is usable until audio is actually queued (SSR / Next.js safety). It ' +
      'also works when the global object cannot take properties (hardened realms).',
    id: 'ssr-import',
    run: async () => {
      const { error, value } = await runInNode(`${importBoth()}
        const onQueue = await import(${JSON.stringify(pathToFileURL(abs('dist/esm/queue.js')).href)});
        const queue = onQueue.createAudioQueue({ logger: null });
        let queueError = '';
        try { await onQueue.queueAudio(queue, '/a.mp3'); } catch (e) { queueError = e.message; }
        console.log(JSON.stringify({
          added,
          config: cjs.getQueueConfig().maxChannels,
          length: onQueue.getQueueLength(queue),
          queueError
        }));`);
      if (error) return fail('Importing the package without a DOM failed', lastLines(error, 20));
      const problems = [];
      if (value.added.length) problems.push(`Import added globals: ${value.added.join(', ')}`);
      const sealed = await runInNode(SEALED_GLOBAL);
      if (sealed.error) {
        const reason = sealed.error.split('\n').find((line) => /Error:/.test(line));
        problems.push(
          `With a global object that cannot take properties: ${reason ?? lastLines(sealed.error, 6).join(' ')}`
        );
      } else if (!sealed.value.sameDefaultQueue || sealed.value.maxChannels !== 64) {
        problems.push('With a global object that cannot take properties: no stable default queue');
      }
      if (value.config !== 64) problems.push('getQueueConfig() did not work without a DOM');
      if (!/browser environment/.test(value.queueError)) {
        problems.push(`queueAudio without a DOM should explain itself, got: "${value.queueError}"`);
      }
      return problems.length === 0
        ? pass('Safe to import during server-side rendering')
        : fail('SSR import problems', problems);
    },
    title: 'SSR-safe import'
  },
  {
    category: 'package',
    dependsOn: ['build'],
    description:
      'Gzipped size of each built format, and the minified + gzipped size an app ships (whole ' +
      'package, and queueAudio alone), stay within the budgets in config.mjs.',
    id: 'bundle-size',
    run: async () => {
      const budget = validationConfig.bundle;
      const measure = (folder) =>
        gzipSync(
          Buffer.concat(
            listFiles(`dist/${folder}`, (p) => p.endsWith('.js')).map((p) => readFileSync(abs(p)))
          ),
          { level: 9 }
        ).length;
      const minified = async (contents) => {
        const result = await build({
          bundle: true,
          format: 'esm',
          logLevel: 'silent',
          minify: true,
          stdin: { contents, resolveDir: abs('.') },
          write: false
        });
        return gzipSync(result.outputFiles[0].contents, { level: 9 }).length;
      };
      const entry = JSON.stringify(abs('dist/esm/index.js'));
      const sizes = {
        cjs: measure('cjs'),
        esm: measure('esm'),
        minifiedFull: await minified(`export * from ${entry};`),
        minifiedQueueAudioOnly: await minified(
          `import { queueAudio } from ${entry}; queueAudio('/a.mp3');`
        ),
        minifiedQueueEntryOnly: await minified(
          `import { createAudioQueue, queueAudio } from ${JSON.stringify(abs('dist/esm/queue.js'))};
           queueAudio(createAudioQueue(), '/a.mp3');`
        )
      };
      const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
      const limits = {
        cjs: budget.cjsGzipBytes,
        esm: budget.esmGzipBytes,
        minifiedFull: budget.minifiedFullGzipBytes,
        minifiedQueueAudioOnly: budget.minifiedQueueAudioOnlyGzipBytes,
        minifiedQueueEntryOnly: budget.minifiedQueueAudioOnlyGzipBytes
      };
      const problems = Object.entries(sizes)
        .filter(([key, bytes]) => bytes > limits[key])
        .map(([key, bytes]) => `${key}: ${kb(bytes)} > budget ${kb(limits[key])}`);
      const summary =
        `min+gz ${kb(sizes.minifiedFull)} (queueAudio only ${kb(sizes.minifiedQueueAudioOnly)}, ` +
        `audioq/queue queueAudio only ${kb(sizes.minifiedQueueEntryOnly)}), ` +
        `dist gz ESM ${kb(sizes.esm)} / CJS ${kb(sizes.cjs)}`;
      return problems.length === 0
        ? pass(summary, { output: JSON.stringify(sizes, null, 2) })
        : fail('Bundle over budget', problems, { output: JSON.stringify(sizes, null, 2) });
    },
    title: 'Bundle size budget'
  },
  {
    category: 'package',
    dependsOn: ['build'],
    description: 'npm pack would publish exactly the allowed files and stay under the size limit.',
    id: 'package-contents',
    run: async () => {
      const result = await runCommand('npm', ['pack', '--dry-run', '--json', '--ignore-scripts']);
      let files;
      let unpackedSize;
      try {
        const parsed = JSON.parse(result.output.slice(result.output.indexOf('[')));
        files = parsed[0].files.map((file) => file.path);
        unpackedSize = parsed[0].unpackedSize;
      } catch {
        return fail('Could not read npm pack output', lastLines(result.output, 20));
      }
      const { allowed, maxUnpackedBytes, required } = validationConfig.packageContents;
      const problems = [
        ...files
          .filter((file) => !allowed.some((pattern) => pattern.test(file)))
          .map((file) => `Unexpected file in package: ${file}`),
        ...required
          .filter((file) => !files.includes(file))
          .map((file) => `Missing from package: ${file}`)
      ];
      if (unpackedSize > maxUnpackedBytes) {
        problems.push(`Unpacked size ${unpackedSize} bytes > ${maxUnpackedBytes}`);
      }
      return problems.length === 0
        ? pass(`${files.length} files, ${(unpackedSize / 1024).toFixed(1)} KB unpacked`)
        : fail('Package contents problems', problems);
    },
    title: 'Published files'
  },
  {
    category: 'package',
    description:
      `The public API (names and signatures) matches ${API_SNAPSHOT_PATH}. Intentional changes: ` +
      'run npm run api:update and add a CHANGELOG entry.',
    id: 'api-snapshot',
    run: async () => {
      if (!exists(API_SNAPSHOT_PATH))
        return fail(`${API_SNAPSHOT_PATH} is missing`, ['Run: npm run api:update']);
      const expected = readJson(API_SNAPSHOT_PATH);
      const actual = readPublishedApi();
      const problems = [];
      if (/"(\/|[A-Za-z]:\\)/.test(JSON.stringify(actual))) {
        problems.push('The API description contains absolute file paths (machine-specific)');
      }
      for (const name of Object.keys(expected)) {
        if (!(name in actual)) problems.push(`Removed export: ${name}`);
        else if (JSON.stringify(expected[name]) !== JSON.stringify(actual[name])) {
          problems.push(
            `Changed: ${name}\n      was: ${expected[name].signature}\n      now: ${actual[name].signature}`
          );
        }
      }
      for (const name of Object.keys(actual)) {
        if (!(name in expected)) problems.push(`New export: ${name}`);
      }
      if (problems.length)
        problems.push('If intentional: npm run api:update, and note it in CHANGELOG.md');
      return problems.length === 0
        ? pass(`${Object.keys(actual).length} exports match the snapshot`)
        : fail('Public API changed', problems);
    },
    title: 'Public API snapshot'
  }
];
