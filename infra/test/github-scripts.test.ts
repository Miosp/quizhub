import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPTS = join(__dirname, '../../.github/scripts');
const HOUR_MS = 60 * 60 * 1000;

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'github-scripts-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true });
});

function run(script: string, environment: Record<string, string>) {
  const { status, stdout, stderr } = spawnSync('bash', [join(SCRIPTS, script)], {
    env: { PATH: process.env.PATH, ...environment },
    encoding: 'utf8',
  });
  return { status, output: stdout + stderr };
}

/** Puts a command in front of the real one. */
function stubCommand(name: string, body: string) {
  writeFileSync(join(directory, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

describe('hold-teardown.sh', () => {
  const hoursFromNow = (hours: number) => new Date(Date.now() + hours * HOUR_MS).toISOString().replace(/\.\d+Z$/, 'Z');

  function decide(keepUpUntil?: string) {
    const outputFile = join(directory, 'output');
    const summaryFile = join(directory, 'summary');
    for (const file of [outputFile, summaryFile]) writeFileSync(file, '');
    const { status } = run('hold-teardown.sh', {
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      ...(keepUpUntil !== undefined && { KEEP_UP_UNTIL: keepUpUntil }),
    });
    return { status, output: readFileSync(outputFile, 'utf8'), summary: readFileSync(summaryFile, 'utf8') };
  }

  test.each([1, 23])('holds the teardown until a time %i hours ahead and says so in the summary', (hours) => {
    const until = hoursFromNow(hours);
    const { status, output, summary } = decide(until);
    expect(status).toBe(0);
    expect(output).toBe('hold=true\n');
    expect(summary).toContain(until);
  });

  test('accepts a time without seconds', () => {
    expect(decide(hoursFromNow(2).replace(/:\d\dZ$/, 'Z')).output).toBe('hold=true\n');
  });

  test.each([
    ['is missing', undefined],
    ['is empty', ''],
    ['has passed', hoursFromNow(-1)],
  ])('does not hold when the time %s', (_, keepUpUntil) => {
    expect(decide(keepUpUntil)).toEqual({ status: 0, output: 'hold=false\n', summary: '' });
  });

  test.each([
    ['too far ahead', hoursFromNow(25)],
    ['a year ahead', hoursFromNow(365 * 24)],
    ['a word that date understands', 'tomorrow'],
    ['a flag', 'true'],
    ['a date only', hoursFromNow(12).slice(0, 10)],
    ['without a time zone', hoursFromNow(2).slice(0, -1)],
    ['an impossible date', '2027-02-30T18:00Z'],
    ['two lines', `${hoursFromNow(2)}\n${hoursFromNow(2)}`],
  ])('does not hold for a value that is %s, and says so in the summary', (_, keepUpUntil) => {
    const { status, output, summary } = decide(keepUpUntil);
    expect(status).toBe(0);
    expect(output).toBe('hold=false\n');
    expect(summary).toContain('KEEP_UP_UNTIL is ignored');
  });
});

describe('require-green-ci.sh', () => {
  const COMMIT = 'a'.repeat(40);

  /** Each answer is what GitHub lists for the commit at one point in time. */
  function check(...answers: { status: string; conclusion: string }[][]) {
    answers.forEach((answer, index) => writeFileSync(join(directory, `answer-${index}`), JSON.stringify(answer)));
    writeFileSync(join(directory, 'calls'), '');
    stubCommand('gh', `cd ${directory}; echo "$*" >> calls; cat "answer-$(($(wc -l < calls) - 1))"`);
    stubCommand('sleep', '');
    return run('require-green-ci.sh', { PATH: `${directory}:${process.env.PATH}`, GITHUB_SHA: COMMIT });
  }

  const succeeded = { status: 'completed', conclusion: 'success' };
  const inProgress = { status: 'in_progress', conclusion: '' };
  const queued = { status: 'queued', conclusion: '' };

  test('accepts a commit with a successful run', () => {
    expect(check([succeeded]).status).toBe(0);
    expect(readFileSync(join(directory, 'calls'), 'utf8')).toContain(`--commit ${COMMIT}`);
  });

  test('waits for a run that has not finished', () => {
    expect(check([queued], [inProgress], [succeeded]).status).toBe(0);
  });

  test.each(['failure', 'cancelled', 'timed_out'])('refuses a commit whose run ended with %s', (conclusion) => {
    const { status, output } = check([inProgress], [{ status: 'completed', conclusion }]);
    expect(status).toBe(1);
    expect(output).toContain(conclusion);
  });

  test('refuses a commit without a run', () => {
    expect(check([]).status).toBe(1);
  });

  test('refuses when GitHub does not answer', () => {
    expect(check().status).not.toBe(0);
  });
});
