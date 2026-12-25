/**
 * Documentation gates: changelog, README coverage, README and JSDoc examples compile, links,
 * license.
 */
import { ENTRY_POINTS, readPublicApi, runtimeApiNames } from '../api.mjs';
import { abs, exists, fail, packageJson, pass, read, sourceFiles, ts } from '../lib.mjs';

const ENTRY = /^## \[(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\](?: - (\S+))?/;

const compareSemver = (a, b) => {
  const [pa, pb] = [a, b].map((v) => v.split('-')[0].split('.').map(Number));
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

/** Extracts ```ts / ```typescript blocks with their starting line, honouring skip markers. */
const codeBlocks = (markdown) => {
  const lines = markdown.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    // Any TypeScript fence counts, including ones with an info string (```ts title="x").
    // tsx (React) examples are not checked: React's types are not a dependency here.
    const open = lines[i].match(/^```(ts|typescript)(\s.*)?$/);
    if (!open) continue;
    // ```ts signature blocks document a function's shape; they are not runnable examples.
    const isSignature = /\bsignature\b/.test(open[2] ?? '');
    const skip =
      /<!--\s*validate:skip\s*-->/.test(lines[i - 1] ?? '') ||
      /<!--\s*validate:skip\s*-->/.test(lines[i - 2] ?? '');
    const start = i + 1;
    let end = start;
    while (end < lines.length && !lines[end].startsWith('```')) end++;
    if (!skip && !isSignature) blocks.push({ code: lines.slice(start, end), line: start + 1 });
    i = end;
  }
  return blocks;
};

/** Page elements an example may use without declaring them. */
const AMBIENT = [
  'declare const button: HTMLButtonElement;',
  'declare const muteButton: HTMLButtonElement;'
];

/**
 * Extracts the fenced blocks of `@example` tags in a source file's JSDoc, with their starting
 * line. An example outside a ts fence is reported, since nothing would check it; tsx examples are
 * not compiled (React's types are not a dependency here).
 */
const jsDocExamples = (path) => {
  const lines = read(path)
    .split('\n')
    .map((line) => line.replace(/^\s*\* ?/, ''));
  const blocks = [];
  const problems = [];
  lines.forEach((line, index) => {
    if (!/^@example\b/.test(line)) return;
    const open = /^```(\w*)/.exec(lines[index + 1] ?? '');
    if (open?.[1] === 'tsx') return;
    if (!open || !['ts', 'typescript'].includes(open[1])) {
      problems.push(
        `${path}:${index + 1} put the @example in a \`\`\`ts fence so it is type-checked`
      );
      return;
    }
    const start = index + 2;
    let end = start;
    while (end < lines.length && !lines[end].startsWith('```')) end++;
    blocks.push({ code: lines.slice(start, end), line: start + 1 });
  });
  return { blocks, problems };
};

/**
 * Typechecks example blocks, in one program, against the source of the package's entry points
 * ('audioq' = src/index.ts, 'audioq/queue' = src/queue.ts). Problems carry the line of the
 * document the block came from.
 * @param examples `{ documentPath, block, specifier?, ambient? }` each: the file the block was
 *   taken from, the block (from codeBlocks or jsDocExamples), the entry point whose names an
 *   example without imports may use (default 'audioq'), and extra declarations it may use
 */
const typecheckBlocks = (examples) => {
  const namesOf = new Map(
    Object.entries(ENTRY_POINTS).map(([specifier, source]) => [
      specifier,
      Object.keys(readPublicApi(source))
    ])
  );
  const files = new Map();
  examples.forEach(({ ambient = [], block, documentPath, specifier = 'audioq' }, index) => {
    const imports = block.code.filter((line) => /^import\s/.test(line));
    const body = block.code.filter((line) => !/^import\s/.test(line));
    // An example that writes its imports is copied whole, so it must compile with exactly those;
    // a short snippet without imports gets every name from the entry point.
    const header = [
      ...(imports.length > 0
        ? imports
        : [`import { ${namesOf.get(specifier).join(', ')} } from '${specifier}';`]),
      ...AMBIENT,
      ...ambient,
      'export async function example(): Promise<void> {'
    ];
    const fileName = abs(`.validation-examples/${documentPath}-example-${index}.ts`);
    files.set(fileName, {
      block,
      documentPath,
      headerLines: header.length,
      text: [...header, ...body, '}'].join('\n')
    });
  });
  if (files.size === 0) return { count: 0, problems: [] };
  const options = {
    lib: ['lib.es2020.d.ts', 'lib.dom.d.ts'],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noUnusedLocals: false,
    paths: { audioq: [abs('src/index.ts')], 'audioq/queue': [abs('src/queue.ts')] },
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2020,
    types: []
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, ...rest) =>
    files.has(fileName)
      ? ts.createSourceFile(fileName, files.get(fileName).text, languageVersion, true)
      : getSourceFile(fileName, languageVersion, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => files.has(fileName) || fileExists(fileName);
  const program = ts.createProgram([...files.keys()], options, host);
  const problems = [];
  for (const [fileName, { block, documentPath, headerLines }] of files) {
    const diagnostics = ts.getPreEmitDiagnostics(program, program.getSourceFile(fileName));
    for (const diagnostic of diagnostics) {
      const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      const docLine = block.line + line - headerLines;
      problems.push(
        `${documentPath}:${docLine} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
      );
    }
  }
  return { count: files.size, problems };
};

export const docGates = [
  {
    category: 'docs',
    description:
      'CHANGELOG.md starts with the package.json version; versions strictly descend; dates are ' +
      'valid, not in the future, and never increase going down the file.',
    id: 'changelog',
    run: async () => {
      if (!exists('CHANGELOG.md')) return fail('CHANGELOG.md is missing');
      const entries = read('CHANGELOG.md')
        .split('\n')
        .map((line, index) => ({ index, match: line.match(ENTRY) }))
        .filter(({ match }) => match)
        .map(({ index, match }) => ({ date: match[2], line: index + 1, version: match[1] }));
      const problems = [];
      const { version } = packageJson();
      if (entries[0]?.version !== version) {
        problems.push(
          `First entry is ${entries[0]?.version ?? 'missing'}, package.json is ${version}`
        );
      }
      const today = new Date().toISOString().slice(0, 10);
      entries.forEach((entry, i) => {
        if (
          !entry.date ||
          !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
          Number.isNaN(Date.parse(entry.date))
        ) {
          problems.push(`CHANGELOG.md:${entry.line} ${entry.version} has no valid YYYY-MM-DD date`);
        } else if (entry.date > today) {
          problems.push(`CHANGELOG.md:${entry.line} ${entry.version} is dated in the future`);
        }
        const next = entries[i + 1];
        if (!next) return;
        if (compareSemver(entry.version, next.version) <= 0) {
          problems.push(
            `CHANGELOG.md:${next.line} ${next.version} should be older than ${entry.version}`
          );
        }
        if (entry.date && next.date && next.date > entry.date) {
          problems.push(
            `CHANGELOG.md:${next.line} ${next.version} (${next.date}) is dated after ${entry.version} (${entry.date})`
          );
        }
      });
      return problems.length === 0
        ? pass(`${entries.length} changelog entries in order`)
        : fail('Changelog problems', problems);
    },
    title: 'Changelog'
  },
  {
    category: 'docs',
    description: 'Every runtime export of the package is mentioned in README.md.',
    id: 'readme-api-coverage',
    run: async () => {
      // HTML comments are invisible to readers, so they do not count as documentation.
      const readme = read('README.md').replace(/<!--[\s\S]*?-->/g, '');
      const missing = runtimeApiNames().filter((name) => !new RegExp(`\\b${name}\\b`).test(readme));
      return missing.length === 0
        ? pass('README mentions every runtime export')
        : fail(
            `${missing.length} export(s) undocumented in README`,
            missing.map((name) => `README.md never mentions ${name}`)
          );
    },
    title: 'README covers the API'
  },
  {
    category: 'docs',
    description:
      'Every ```ts example in README.md compiles against the real API ' +
      '(opt out per block with <!-- validate:skip -->).',
    id: 'readme-examples-compile',
    run: async () => {
      const documents = ['README.md', 'MIGRATION.md'].filter(exists);
      const { count, problems } = typecheckBlocks(
        documents.flatMap((documentPath) =>
          codeBlocks(read(documentPath)).map((block) => ({ block, documentPath }))
        )
      );
      for (const doc of documents) {
        read(doc)
          .split('\n')
          .forEach((line, index) => {
            if (/^```(js|javascript|jsx)\b/.test(line)) {
              problems.push(`${doc}:${index + 1} use a ts fence so the example is type-checked`);
            }
          });
      }
      return problems.length === 0
        ? pass(`${count} README and MIGRATION examples compile`)
        : fail(`${problems.length} example error(s)`, problems);
    },
    title: 'README examples compile'
  },
  {
    category: 'docs',
    description:
      'Every @example in the JSDoc of src compiles against the real API: editors show these from ' +
      "the published declarations. Examples in src/queue.ts use 'audioq/queue' and a declared " +
      "`queue`; the others use 'audioq'.",
    id: 'jsdoc-examples-compile',
    run: async () => {
      const problems = [];
      const examples = sourceFiles().flatMap((documentPath) => {
        const found = jsDocExamples(documentPath);
        problems.push(...found.problems);
        const onQueue = documentPath === ENTRY_POINTS['audioq/queue'];
        return found.blocks.map((block) => ({
          ambient: onQueue ? ["declare const queue: import('audioq/queue').AudioQueue;"] : [],
          block,
          documentPath,
          specifier: onQueue ? 'audioq/queue' : 'audioq'
        }));
      });
      const { count, problems: errors } = typecheckBlocks(examples);
      problems.push(...errors);
      return problems.length === 0
        ? pass(`${count} JSDoc examples compile`)
        : fail(`${problems.length} JSDoc example error(s)`, problems);
    },
    title: 'JSDoc examples compile'
  },
  {
    category: 'docs',
    description: 'Relative links in Markdown files point to files that exist.',
    id: 'docs-links',
    run: async () => {
      const problems = [];
      for (const doc of ['README.md', 'MIGRATION.md', 'CHANGELOG.md'].filter(exists)) {
        const text = read(doc);
        const inline = [...text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]);
        const reference = [...text.matchAll(/^\s*\[[^\]]+\]:\s*<?([^>\s#]+)/gm)].map((m) => m[1]);
        for (const target of [...inline, ...reference]) {
          if (/^[a-z]+:/i.test(target)) continue;
          if (!exists(target.replace(/^\.\//, '')))
            problems.push(`${doc} links to missing ${target}`);
        }
      }
      return problems.length === 0
        ? pass('All relative links resolve')
        : fail('Broken links', problems);
    },
    title: 'Docs links'
  },
  {
    category: 'docs',
    description: 'LICENSE exists and matches the MIT license declared in package.json.',
    id: 'license',
    run: async () => {
      if (!exists('LICENSE')) return fail('LICENSE is missing');
      const text = read('LICENSE');
      const problems = [];
      if (!/MIT License/.test(text)) problems.push('LICENSE is not the MIT license text');
      if (!/Copyright \(c\) \d{4}/i.test(text)) problems.push('LICENSE has no copyright line');
      if (packageJson().license !== 'MIT') problems.push('package.json license is not MIT');
      return problems.length === 0
        ? pass('MIT license present')
        : fail('License problems', problems);
    },
    title: 'License'
  }
];
