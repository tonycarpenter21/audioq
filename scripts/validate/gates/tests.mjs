/**
 * Gates about the tests themselves: pairing with source files, coverage of every exported symbol,
 * and test quality (assertions present, nothing focused or skipped, no global timer hacks).
 */
import { validationConfig } from '../config.mjs';
import { TEST_QUALITY_SAMPLES } from './test-quality-samples.mjs';
import {
  exists,
  fail,
  getSourceFile,
  lineOf,
  pass,
  publicMembers,
  read,
  referencedNames,
  runtimeExports,
  sourceFiles,
  testFiles,
  testSupportFiles,
  ts
} from '../lib.mjs';

/** src/foo/bar.ts -> __tests__/foo/bar.test.ts */
const testPathFor = (sourcePath) =>
  sourcePath.replace(/^src\//, '__tests__/').replace(/\.ts$/, '.test.ts');

/** Test files that cover a source file: bar.test.ts plus variants like bar.ssr.test.ts. */
const testsFor = (sourcePath) => {
  const base = testPathFor(sourcePath).replace(/\.test\.ts$/, '');
  return testFiles().filter((path) => path === `${base}.test.ts` || path.startsWith(`${base}.`));
};

const isShared = (path) =>
  validationConfig.testPairing.sharedTestDirectories.some((dir) => path.startsWith(dir));

/** Whether a source file only re-exports other modules (index.ts). */
const isReExportOnly = (sourcePath) => runtimeExports(sourcePath).length === 0;

/** Jest globals that run tests. */
const TEST_ROOTS = new Set(['describe', 'test', 'it']);
/** Modifiers that focus, skip, or weaken tests. */
const BANNED_MODIFIERS = new Set(['only', 'skip', 'todo', 'failing', 'concurrent']);
/** Aliases for focused or skipped tests. */
const BANNED_ALIASES = new Set(['fdescribe', 'fit', 'xdescribe', 'xit', 'xtest']);

/** Root identifier and member names of a call like `test.only.each(...)`. */
const chainOf = (expression) => {
  const members = [];
  let current = expression;
  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current)) {
    if (ts.isPropertyAccessExpression(current)) {
      members.unshift(current.name.text);
      current = current.expression;
    } else {
      current = current.expression;
    }
  }
  return { members, root: ts.isIdentifier(current) ? current.text : undefined };
};

export const testGates = [
  {
    category: 'tests',
    description:
      'Every src file has a matching __tests__ file, and every test file maps to a src file ' +
      '(except shared test helpers). Tests live next to the code they exercise, not in one-off suites.',
    id: 'test-file-pairing',
    run: async () => {
      const problems = [];
      for (const source of sourceFiles()) {
        if (!exists(testPathFor(source))) {
          problems.push(`${source} has no test file (expected ${testPathFor(source)})`);
        }
      }
      for (const test of testFiles()) {
        if (isShared(test)) continue;
        const base = test
          .replace(/^__tests__\//, 'src/')
          .replace(/(\.[a-z0-9-]+)?\.test\.ts$/, '.ts');
        if (!exists(base)) problems.push(`${test} does not match any source file`);
      }
      return problems.length === 0
        ? pass(`${sourceFiles().length} source files each have a test file`)
        : fail(`${problems.length} pairing problem(s)`, problems);
    },
    title: 'Every file has a test file'
  },
  {
    category: 'tests',
    dependsOn: ['test-file-pairing'],
    description:
      'Crawls every exported function, class, constant and enum, and every public class method, ' +
      'and checks that the matching test file references it.',
    id: 'exported-symbols-tested',
    run: async () => {
      const problems = [];
      let checked = 0;
      for (const source of sourceFiles()) {
        if (isReExportOnly(source)) continue;
        const tests = testsFor(source);
        const referenced = new Set(tests.flatMap((test) => [...referencedNames(test)]));
        for (const symbol of runtimeExports(source)) {
          checked++;
          if (!referenced.has(symbol.name)) {
            problems.push(
              `${source}: export "${symbol.name}" is never referenced in ${tests.join(', ') || 'any test'}`
            );
          }
          if (symbol.kind !== 'class') continue;
          for (const member of publicMembers(symbol.node)) {
            checked++;
            if (!referenced.has(member.name.text)) {
              problems.push(
                `${source}: ${symbol.name}.${member.name.text}() is never referenced in tests`
              );
            }
          }
        }
      }
      return problems.length === 0
        ? pass(`All ${checked} exported symbols and public methods are referenced by tests`)
        : fail(`${problems.length} untested symbol(s)`, problems);
    },
    title: 'Every exported function and method is tested'
  },
  {
    category: 'tests',
    description:
      'Every test is an inline function with at least one expect(...) finished by a matcher ' +
      'call on a path that always runs (not only in a branch, a loop, a per-element callback, ' +
      'a try with a catch, or after an early return), no expect(...) lacks its matcher, and ' +
      'nothing is focused, skipped or weakened (.only, .skip, .todo, .failing, .concurrent, ' +
      'fit, xit, ... in any combination, e.g. test.only.each).',
    id: 'test-quality',
    run: async () => {
      const selfCheck = checkSamples();
      if (selfCheck.length > 0) return fail('The gate misjudges its own samples', selfCheck);
      const problems = [];
      let tests = 0;
      for (const path of testFiles()) {
        const result = checkTestFile(path, getSourceFile(path));
        tests += result.tests.length;
        problems.push(...result.problems);
      }
      return problems.length === 0
        ? pass(`${tests} tests checked: all assert something, none focused or skipped`)
        : fail(`${problems.length} test quality problem(s)`, problems);
    },
    title: 'Test quality'
  },
  {
    category: 'tests',
    description:
      'Tests and helpers must not replace global timers or Promise with fakes of their own ' +
      '(they hide timing bugs). Use jest.useFakeTimers() instead.',
    id: 'no-global-timer-hacks',
    run: async () => {
      const timers =
        '(setTimeout|setInterval|clearTimeout|clearInterval|requestAnimationFrame|Promise|queueMicrotask)';
      const patterns = [
        new RegExp(`\\b(global|globalThis|window|self)\\.${timers}\\s*=`),
        new RegExp(
          `defineProperty\\(\\s*(global|globalThis|window|self)\\s*,\\s*['"]${timers}['"]`
        ),
        new RegExp(
          `spyOn\\(\\s*(global|globalThis|window|self)\\s*,\\s*['"]${timers}['"]\\s*\\)\\s*\\.\\s*mock(Implementation|ReturnValue)`
        )
      ];
      const problems = [];
      for (const path of [...testSupportFiles(), 'jest.config.js']) {
        read(path)
          .split('\n')
          .forEach((line, index) => {
            if (patterns.some((pattern) => pattern.test(line))) {
              problems.push(`${path}:${index + 1} ${line.trim()}`);
            }
          });
      }
      if (/setupFiles(AfterEnv)?/.test(read('jest.config.js'))) {
        problems.push(
          'jest.config.js: global setup files are not allowed; import helpers explicitly'
        );
      }
      return problems.length === 0
        ? pass('No global timer or Promise replacements in tests or helpers')
        : fail('Tests replace globals', problems);
    },
    title: 'No global timer hacks in tests'
  }
];

const NO_ASSERTION =
  'test has no expect(...) with a matcher that always runs (see alwaysAsserts in ' +
  'scripts/validate/gates/tests.mjs; expect.hasAssertions() covers expectations in loops ' +
  'and callbacks)';

/**
 * Checks one parsed test file.
 * @returns the problems found, and each test call with whether it always asserts
 */
function checkTestFile(path, file) {
  const problems = [];
  const tests = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const { members, root } = chainOf(node.expression);
      const banned = members.find((member) => BANNED_MODIFIERS.has(member));
      if (root && BANNED_ALIASES.has(root)) {
        problems.push(`${path}:${lineOf(file, node)} ${root}() focuses or skips tests`);
      } else if (root && TEST_ROOTS.has(root) && banned) {
        problems.push(`${path}:${lineOf(file, node)} ${root}.${members.join('.')} is not allowed`);
      }
      if (isTestCall(node.expression)) {
        const body = node.arguments[1];
        const inline = body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body));
        const asserts = Boolean(inline) && alwaysAsserts(body);
        tests.push({ asserts, node });
        if (!inline) {
          problems.push(`${path}:${lineOf(file, node)} test body must be an inline function`);
        } else if (!asserts) {
          problems.push(`${path}:${lineOf(file, node)} ${NO_ASSERTION}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const bare of bareExpects(file)) {
    problems.push(
      `${path}:${lineOf(file, bare)} expect(...) without a matcher call checks nothing`
    );
  }
  return { problems, tests };
}

/**
 * Runs the gate on its own samples (test-quality-samples.mjs): tests titled HOLLOW must be
 * reported and tests titled OK accepted, so a change that blinds the gate fails the gate.
 * @returns one problem per misjudged sample
 */
function checkSamples() {
  const path = 'scripts/validate/gates/test-quality-samples.mjs';
  const file = ts.createSourceFile(path, TEST_QUALITY_SAMPLES, ts.ScriptTarget.Latest, true);
  const { tests } = checkTestFile(path, file);
  const problems = tests
    .map(({ asserts, node }) => ({ asserts, title: node.arguments[0]?.text ?? '' }))
    .filter(({ asserts, title }) => asserts !== title.startsWith('OK '))
    .map(({ asserts, title }) => `sample "${title}" was ${asserts ? 'accepted' : 'reported'}`);
  if (tests.length === 0) problems.push('no samples found');
  return problems;
}

/** test(...), it(...), test.each(...)(...) */
function isTestCall(expression) {
  if (ts.isIdentifier(expression)) return ['test', 'it'].includes(expression.text);
  if (ts.isCallExpression(expression)) return isEachCall(expression.expression);
  return false;
}

function isEachCall(expression) {
  return (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === 'each' &&
    ts.isIdentifier(expression.expression) &&
    ['test', 'it'].includes(expression.expression.text)
  );
}

/** Names of the functions a node calls directly (`check()`), for alwaysAsserts. */
function calledNames(node) {
  const names = new Set();
  const visit = (child) => {
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) {
      names.add(child.expression.text);
    }
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return names;
}

/** Whether a nested function in a test body runs: passed straight to a call, or called by name. */
function functionRuns(fn, called) {
  const parent = fn.parent;
  if (ts.isCallExpression(parent) && parent.arguments.includes(fn)) return true;
  const name = ts.isFunctionDeclaration(fn)
    ? fn.name
    : ts.isVariableDeclaration(parent) && parent.initializer === fn
      ? parent.name
      : undefined;
  return name !== undefined && ts.isIdentifier(name) && called.has(name.text);
}

const isFunction = (node) =>
  ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);

/** `expect(...)`, as opposed to `expect.anything()` or a matcher call. */
const isExpectCall = (node) =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === 'expect';

/**
 * Whether an `expect(...)` is finished by a matcher call: `expect(a).toBe(b)`,
 * `expect(promise).resolves.not.toBe(b)`. A bare `expect(a === b)` checks nothing.
 */
function hasMatcherCall(expectCall) {
  let chain = expectCall;
  while (ts.isPropertyAccessExpression(chain.parent) && chain.parent.expression === chain) {
    chain = chain.parent;
  }
  return (
    chain !== expectCall && ts.isCallExpression(chain.parent) && chain.parent.expression === chain
  );
}

/**
 * `expect.hasAssertions()` or `expect.assertions(n)` with n above 0: Jest then fails the test
 * itself when no expectation ran.
 */
const demandsAssertions = (node) =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === 'expect' &&
  (node.expression.name.text === 'hasAssertions' ||
    (node.expression.name.text === 'assertions' &&
      node.arguments[0] !== undefined &&
      ts.isNumericLiteral(node.arguments[0]) &&
      Number(node.arguments[0].text) > 0));

/** Array methods that call their callback once per element: never, for an empty array. */
const PER_ELEMENT_METHODS = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'map',
  'reduce',
  'some'
]);

/** The receiver of a per-element array method whose callback is `fn`: `items` in `items.forEach(fn)`. */
const perElementReceiver = (fn) =>
  ts.isCallExpression(fn.parent) &&
  fn.parent.arguments.includes(fn) &&
  ts.isPropertyAccessExpression(fn.parent.expression) &&
  PER_ELEMENT_METHODS.has(fn.parent.expression.name.text)
    ? fn.parent.expression.expression
    : undefined;

/** The initializer of the `const` an identifier names, looked up through the enclosing blocks. */
function constInitializer(identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (isFunction(scope) && scope.parameters.some((p) => p.name.getText() === identifier.text)) {
      return undefined;
    }
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find(
        (d) => ts.isIdentifier(d.name) && d.name.text === identifier.text
      );
      if (!declaration) continue;
      return statement.declarationList.flags & ts.NodeFlags.Const
        ? declaration.initializer
        : undefined;
    }
  }
  return undefined;
}

/**
 * Whether a collection can be seen to have elements: `[a, b]`, `Array.from({ length: 3 }, ...)`,
 * or a `const` initialized with one of those. A loop over it runs at least once.
 */
function hasElements(expression) {
  let node = expression;
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    node = node.expression;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((element) => !ts.isSpreadElement(element));
  }
  if (ts.isIdentifier(node)) {
    const initializer = constInitializer(node);
    return initializer !== undefined && hasElements(initializer);
  }
  if (ts.isCallExpression(node) && node.expression.getText() === 'Array.from') {
    const length = ts.isObjectLiteralExpression(node.arguments[0] ?? node)
      ? node.arguments[0].properties.find((p) => p.name?.getText() === 'length')
      : undefined;
    return (
      length !== undefined &&
      ts.isPropertyAssignment(length) &&
      ts.isNumericLiteral(length.initializer) &&
      Number(length.initializer.text) > 0
    );
  }
  return false;
}

/** Whether a statement contains a `return` of the function it is in (not of a nested function). */
function containsReturn(node) {
  let found = false;
  const visit = (child) => {
    if (found || isFunction(child)) return;
    if (ts.isReturnStatement(child)) found = true;
    else ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/**
 * The part of a node that runs whenever the node does, when the rest may not: the condition of an
 * `if`, ternary, `switch` or `while`, the collection of a `for...of`, the left side of
 * `&&`/`||`/`??`. `undefined` for nodes that run as a whole.
 */
function alwaysEvaluatedPart(node) {
  if (ts.isIfStatement(node) || ts.isSwitchStatement(node) || ts.isWhileStatement(node)) {
    return [node.expression];
  }
  if (ts.isConditionalExpression(node)) return [node.condition];
  if (ts.isForOfStatement(node) || ts.isForInStatement(node)) return [node.expression];
  if (ts.isForStatement(node)) return node.initializer ? [node.initializer] : [];
  if (ts.isCatchClause(node)) return [];
  if (
    ts.isBinaryExpression(node) &&
    [
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken
    ].includes(node.operatorToken.kind)
  ) {
    return [node.left];
  }
  return undefined;
}

/**
 * Whether a test body makes an assertion on a path that always runs: an `expect(...)` finished by
 * a matcher call, or `expect.hasAssertions()` / `expect.assertions(n)`, which make Jest check at
 * run time. These do not count, because they may never execute:
 * - anything inside an `if`, a ternary, a `switch`, a `catch`, the right side of `&&`/`||`/`??`,
 *   or a function that is never called;
 * - the body of a loop (`for`, `for...of`, `for...in`, `while`) and the callback of a per-element
 *   array method (`forEach`, `map`, ...): an empty collection runs them zero times. A `for...of`
 *   or a per-element method over a collection that can be seen to have elements does count;
 * - a `try` block that has a `catch`: the `catch` swallows a failed expectation;
 * - anything after a statement that may `return` (an `if (...) return;`, a `return` in a loop).
 * (A callback of any other call counts: whether it runs depends on values the gate cannot see.)
 */
function alwaysAsserts(body) {
  let found = false;
  const called = calledNames(body);
  // `scope.left`: the function being walked may already have returned.
  const visit = (node, scope) => {
    if (found || scope.left) return;
    if (isFunction(node)) {
      const receiver = perElementReceiver(node);
      if (functionRuns(node, called) && (receiver === undefined || hasElements(receiver))) {
        ts.forEachChild(node, (child) => visit(child, { left: false }));
      }
      return;
    }
    if ((isExpectCall(node) && hasMatcherCall(node)) || demandsAssertions(node)) {
      found = true;
      return;
    }
    const part = alwaysEvaluatedPart(node);
    if (ts.isForOfStatement(node) && hasElements(node.expression)) {
      ts.forEachChild(node, (child) => visit(child, scope));
    } else if (part) part.forEach((child) => visit(child, scope));
    else if (ts.isTryStatement(node) && node.catchClause) {
      if (node.finallyBlock) visit(node.finallyBlock, scope);
    } else ts.forEachChild(node, (child) => visit(child, scope));
    if (ts.isStatement(node) && !ts.isBlock(node) && containsReturn(node)) scope.left = true;
  };
  ts.forEachChild(body, (child) => visit(child, { left: false }));
  return found;
}

/** Every `expect(...)` in a file that no matcher call finishes, e.g. `expect(a === b);`. */
function bareExpects(file) {
  const bare = [];
  const visit = (node) => {
    if (isExpectCall(node) && !hasMatcherCall(node)) bare.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return bare;
}
