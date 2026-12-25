/**
 * Sample tests the test-quality gate checks itself against on every run: each test titled
 * `HOLLOW ...` can pass without asserting anything and must be reported; each titled `OK ...`
 * must be accepted. Kept as text, so the tools that read real test files leave it alone.
 */
export const TEST_QUALITY_SAMPLES = `
const known = [1, 2];
const unknown: number[] = load();

describe('samples', () => {
  const labels = ['a'];

  test('HOLLOW expect() without a matcher', () => {
    expect(value === 999);
  });
  test('HOLLOW matcher named but not called', () => {
    expect(value).toBe;
  });
  test('HOLLOW loop over an empty array', () => {
    for (const item of [] as number[]) expect(item).toBe(999);
  });
  test('HOLLOW loop over an array the gate cannot see into', () => {
    for (const item of unknown) expect(item).toBe(999);
  });
  test('HOLLOW while loop', () => {
    while (value < 3) expect(value++).toBe(1);
  });
  test('HOLLOW per-element callback over an empty array', () => {
    ([] as number[]).forEach((item) => expect(item).toBe(1));
  });
  test('HOLLOW per-element callback over an array the gate cannot see into', () => {
    unknown.map((item) => expect(item).toBe(1));
  });
  test('HOLLOW a parameter hides a const that has elements', () => {
    const check = (known: number[]): void => known.forEach((item) => expect(item).toBe(1));
    check([]);
  });
  test('HOLLOW expectation after a conditional return', () => {
    if (value === 1) return;
    expect(true).toBe(false);
  });
  test('HOLLOW expectation after a return inside a loop', () => {
    for (const item of known) {
      if (item > 0) return;
    }
    expect(true).toBe(false);
  });
  test('HOLLOW expectation only in a branch', () => {
    if (value === 1) expect(value).toBe(1);
  });
  test('HOLLOW expectation only in a switch case', () => {
    switch (value) {
      case 5:
        expect(value).toBe(6);
        break;
      default:
    }
  });
  test('HOLLOW failed expectation swallowed by a catch', () => {
    try {
      expect(1).toBe(2);
    } catch {
      // nothing
    }
  });
  test('HOLLOW expectation only in a catch', () => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });
  test('HOLLOW expectation in a function that is never called', () => {
    const check = (): void => expect(value).toBe(1);
    void check;
  });
  test('HOLLOW expect.assertions(0)', () => {
    expect.assertions(0);
  });

  test('OK plain expectation', () => {
    expect(value).toBe(1);
  });
  test('OK promise matcher chain', async () => {
    await expect(promise).resolves.not.toBe(2);
  });
  test('OK returned expectation', () => {
    return expect(promise).resolves.toBe(1);
  });
  test('OK expect.hasAssertions() before a loop', () => {
    expect.hasAssertions();
    for (const item of unknown) expect(item).toBe(1);
  });
  test('OK expect.assertions(n) before a callback', () => {
    expect.assertions(2);
    unknown.forEach((item) => expect(item).toBe(1));
  });
  test('OK loop over a const that has elements', () => {
    for (const item of known) expect(item).toBeGreaterThan(0);
  });
  test('OK per-element callback over an outer const that has elements', () => {
    labels.forEach((label) => expect(label).toBe('a'));
  });
  test('OK per-element callback over an array literal', () => {
    ['a', 'b'].forEach((label) => expect(label).toHaveLength(1));
  });
  test('OK per-element callback over Array.from with a length', () => {
    const spies = Array.from({ length: 3 }, () => jest.fn());
    spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
  });
  test('OK expectation before a conditional return', () => {
    expect(value).toBe(1);
    if (value === 1) return;
    expect(value).toBe(2);
  });
  test('OK conditional return of a nested callback only', () => {
    const kept = unknown.filter((item) => {
      if (item > 5) return false;
      return true;
    });
    expect(kept).toEqual([1]);
  });
  test('OK conditional throw before the expectation', () => {
    if (value !== 1) throw new Error('setup failed');
    expect(value).toBe(1);
  });
  test('OK try with finally and no catch', () => {
    try {
      expect(value).toBe(1);
    } finally {
      cleanUp();
    }
  });
  test('OK helper called by name', () => {
    const check = (): void => expect(value).toBe(1);
    check();
  });
  test('OK callback passed to a call', async () => {
    await waitFor(() => expect(value).toBe(1));
  });
  test('OK body of do...while', () => {
    do expect(value++).toBe(0);
    while (value < 1);
  });
  test.each([1, 2])('OK table test %s', (item) => {
    expect(item).toBeGreaterThan(0);
  });
});
`;
