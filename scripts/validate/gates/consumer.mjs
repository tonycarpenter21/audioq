/**
 * Gate about the package as an app receives it: the tarball `npm pack` produces is installed into
 * a throwaway project, and small consumers are type-checked against it the ways apps resolve
 * packages. Nothing is downloaded: the tarball has no dependencies and the compiler is this
 * repository's own.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, lastLines, pass, runCommand, ts } from '../lib.mjs';

/**
 * Uses both entry points. Each `@ts-expect-error` line is an error only when the types really
 * resolved: had they resolved to `any`, the directive would be unused and the compile would fail.
 */
const USE_TYPES = `import {
  FadeType,
  connectMediaSession,
  createChannelStore,
  getDefaultAudioQueue,
  queueAudio,
  type AudioInfo,
  type AudioMetadata
} from 'audioq';
import { createAudioQueue, queueAudio as queueOn, type AudioQueue } from 'audioq/queue';

const queue: AudioQueue = createAudioQueue({ maxChannels: 4 });
const sameType: AudioQueue = getDefaultAudioQueue();
const metadata: AudioMetadata = { title: 'Episode 42', episode: 42 };
const queued = queueOn(queue, '/a.mp3', 0, { metadata });
const info: AudioInfo | null = createChannelStore(0, queue).getSnapshot().current;
// @ts-expect-error a function is not a number
const functionIsTyped: number = queueAudio;
// @ts-expect-error a promise is not a number
const resultIsTyped: number = queued;
// @ts-expect-error an enum member is not a number
const enumIsTyped: number = FadeType.Gentle;
// @ts-expect-error a function is not a string
const sessionIsTyped: string = connectMediaSession;
// @ts-expect-error a queue has no methods
queue.queueAudio('/a.mp3');
export { enumIsTyped, functionIsTyped, info, resultIsTyped, sameType, sessionIsTyped };
`;

/** A CommonJS module (or a CommonJS dependency's typings) that takes a queue and a fade preset. */
const HELPER_CTS = `import { FadeType } from 'audioq';
import { pauseWithFade, type AudioQueue } from 'audioq/queue';

export const fadeOut = (queue: AudioQueue, fade: FadeType = FadeType.Gentle): Promise<void> =>
  pauseWithFade(queue, fade);
`;

/**
 * An ES module that hands its queues to the CommonJS helper. At run time both builds share their
 * state; this compiles only when `import` and `require` also name the same types.
 */
const APP_MTS = `import { FadeType, getDefaultAudioQueue } from 'audioq';
import { createAudioQueue } from 'audioq/queue';
import { fadeOut } from './helper.cjs';

void fadeOut(createAudioQueue());
void fadeOut(getDefaultAudioQueue(), FadeType.Linear);
`;

const FILES = {
  'app.mts': APP_MTS,
  'helper.cts': HELPER_CTS,
  'use.cts': USE_TYPES,
  'use.mts': USE_TYPES,
  'use.ts': USE_TYPES
};

/** TypeScript 6 reports the `node10` resolution as deprecated unless told the use is deliberate. */
const deliberate =
  Number(ts.versionMajorMinor.split('.')[0]) >= 6 ? { ignoreDeprecations: '6.0' } : {};

/**
 * How apps resolve packages. `node16` and `nodenext` read the `exports` map and tell ES modules
 * (.mts) from CommonJS (.cts); `bundler` reads `exports` with the `import` condition; `node10`
 * ignores `exports` and uses `types` and the queue/ folder.
 */
const MODES = [
  {
    files: ['use.mts', 'use.cts', 'app.mts', 'helper.cts'],
    name: 'node16',
    options: { module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 }
  },
  {
    files: ['use.mts', 'use.cts', 'app.mts', 'helper.cts'],
    name: 'nodenext',
    options: { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
  },
  {
    files: ['use.ts'],
    name: 'bundler',
    options: { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler }
  },
  {
    files: ['use.ts'],
    name: 'node10',
    options: {
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      ...deliberate
    }
  }
];

/** Strict, with the package's own declarations checked too (only the built-in libraries are skipped). */
const BASE_OPTIONS = {
  exactOptionalPropertyTypes: true,
  lib: ['lib.es2020.d.ts', 'lib.dom.d.ts'],
  noEmit: true,
  skipDefaultLibCheck: true,
  skipLibCheck: false,
  strict: true,
  target: ts.ScriptTarget.ES2020,
  types: []
};

/** Compiles the consumers one mode at a time; problems name the mode and the file. */
const typecheck = (project) => {
  const problems = [];
  for (const { files, name, options } of MODES) {
    const program = ts.createProgram(
      files.map((file) => join(project, file)),
      { ...BASE_OPTIONS, ...options }
    );
    for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
      const where = diagnostic.file
        ? `${diagnostic.file.fileName.replace(`${project.split('\\').join('/')}/`, '')}:${
            diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
          } `
        : '';
      problems.push(`${name}: ${where}${message}`);
    }
  }
  return problems;
};

/** Runs both entry points from the installed package, as ES module and as CommonJS. */
const RUN_INSTALLED = `
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const esm = await import('audioq');
const onQueue = await import('audioq/queue');
const cjs = require('audioq');
const cjsOnQueue = require('audioq/queue');
if (esm.getDefaultAudioQueue() !== cjs.getDefaultAudioQueue()) throw new Error('two default queues');
if (onQueue.getQueueLength(cjsOnQueue.createAudioQueue()) !== 0) throw new Error('queue not usable');
`;

export const consumerGates = [
  {
    category: 'package',
    dependsOn: ['build'],
    description:
      'Packs the tarball, installs it into a temporary project (offline: it has no dependencies) ' +
      'and type-checks consumers of both entry points under node16 and nodenext (as ES module ' +
      'and as CommonJS, including an ES module that passes its queue to a CommonJS module), ' +
      'bundler and node10, with the declarations themselves checked. Then loads the installed ' +
      'package both ways.',
    id: 'consumer-types',
    run: async () => {
      const work = mkdtempSync(join(tmpdir(), 'audioq-consumer-'));
      try {
        const packed = await runCommand('npm', [
          'pack',
          '--ignore-scripts',
          '--pack-destination',
          work
        ]);
        const tarball = readdirSync(work).find((name) => name.endsWith('.tgz'));
        if (packed.code !== 0 || !tarball) {
          return fail('npm pack failed', lastLines(packed.output, 20));
        }
        const project = join(work, 'project');
        mkdirSync(project);
        writeFileSync(
          join(project, 'package.json'),
          `${JSON.stringify({ name: 'consumer', private: true, type: 'module' })}\n`
        );
        const installed = await runCommand(
          'npm',
          [
            'install',
            join(work, tarball),
            '--offline',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--no-package-lock'
          ],
          { cwd: project }
        );
        if (installed.code !== 0) {
          return fail('Installing the tarball failed', lastLines(installed.output, 20));
        }
        for (const [name, text] of Object.entries(FILES)) {
          writeFileSync(join(project, name), text);
        }
        const problems = typecheck(project);
        const ran = await runCommand(
          process.execPath,
          ['--input-type=module', '-e', RUN_INSTALLED],
          {
            cwd: project
          }
        );
        if (ran.code !== 0) {
          problems.push(
            `The installed package failed to run: ${lastLines(ran.output, 5).join(' ')}`
          );
        }
        return problems.length === 0
          ? pass(
              `Consumers of the installed tarball compile under ${MODES.map(({ name }) => name).join(', ')} and run`
            )
          : fail('A consumer of the installed tarball does not compile or run', problems);
      } finally {
        rmSync(work, { force: true, recursive: true });
      }
    },
    title: 'Installed package type-checks for consumers'
  }
];
