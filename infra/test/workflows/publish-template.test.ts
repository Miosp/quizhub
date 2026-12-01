import { PUBLISH_TEMPLATE } from './definitions';
import { Execution, StateError, TaskHandler, simulate } from './simulator';

const SUBMISSION_ID = '7d3f';
const IMAGE_KEYS = ['resized/host/a.webp'];
const TEXTS = ['Which planet is the largest?'];

const submission = (overrides = {}) => ({
  submissionId: SUBMISSION_ID,
  attempt: 1,
  skipChecks: false,
  texts: TEXTS,
  imageKeys: IMAGE_KEYS,
  ...overrides,
});

const DEFAULTS: Record<string, unknown> = {
  TextCheck: { Payload: { ok: true, reasons: [] } },
  ImageCheck: { Payload: { ok: true, reasons: [] } },
  DuplicateCheck: { duplicateOf: null },
  QueueForReview: { decision: 'approve' },
  Reject: { status: 'rejected' },
  UndoPublication: { status: 'rejected' },
  ReturnToQueue: { changed: true },
};

const run = (answers: Record<string, unknown> = {}, input = submission()) => {
  const handler: TaskHandler = ({ state }) => {
    const answer = state in answers ? answers[state] : DEFAULTS[state];
    if (answer instanceof StateError) throw answer;
    return answer;
  };
  return simulate(PUBLISH_TEMPLATE, input, handler);
};

const stateNames = ({ calls }: Execution) => calls.map(({ state }) => state);
const reasonOf = ({ calls }: Execution, state: string) =>
  calls.find((call) => call.state === state)!.args.MessageBody.payload.reason;
const failed = (error = 'HandlerError') => new StateError(error);

test('an approved submission is published', async () => {
  const execution = await run();
  expect(execution.status).toBe('SUCCEEDED');
  expect(stateNames(execution)).toEqual([
    'EmitSubmitted',
    'TextCheck',
    'ImageCheck',
    'DuplicateCheck',
    'QueueForReview',
    'CopyMedia',
    'MarkPublished',
    'EmitPublished',
  ]);
});

test('functions and commands get their payload', async () => {
  const { calls } = await run();
  const args = Object.fromEntries(calls.map((call) => [call.state, call.args]));
  expect(args.TextCheck.Payload).toEqual({ texts: TEXTS });
  expect(args.ImageCheck.Payload).toEqual({ imageKeys: IMAGE_KEYS });
  expect(args.CopyMedia.Payload).toEqual({ templateId: SUBMISSION_ID, imageKeys: IMAGE_KEYS });
  for (const command of ['DuplicateCheck', 'MarkPublished']) {
    expect(args[command].MessageBody).toEqual({
      command,
      taskToken: expect.stringMatching(/^token-/),
      payload: { submissionId: SUBMISSION_ID },
    });
  }
  expect(args.QueueForReview.MessageBody.payload).toEqual({ submissionId: SUBMISSION_ID, attempt: 1 });
  expect(args.EmitPublished.Entries[0]).toMatchObject({
    Source: 'quizhub.library',
    DetailType: 'TemplatePublished',
    Detail: { submissionId: SUBMISSION_ID, templateId: SUBMISSION_ID, attempt: 1 },
  });
});

test('a submission without images is published', async () => {
  const execution = await run({}, submission({ imageKeys: [] }));
  expect(stateNames(execution)).toContain('EmitPublished');
});

test('a resumed submission skips the automated checks', async () => {
  const execution = await run({}, submission({ skipChecks: true, attempt: 2 }));
  expect(stateNames(execution)).toEqual([
    'EmitSubmitted',
    'QueueForReview',
    'CopyMedia',
    'MarkPublished',
    'EmitPublished',
  ]);
});

test.each([
  ['text', { TextCheck: { Payload: { ok: false, reasons: ['bad word', 'another'] } } }, 'bad word; another'],
  ['images', { ImageCheck: { Payload: { ok: false, reasons: ['violence'] } } }, 'violence'],
  ['a duplicate', { DuplicateCheck: { duplicateOf: 'abc' } }, 'duplicate of template abc'],
  [
    'several checks',
    {
      TextCheck: { Payload: { ok: false, reasons: ['bad word'] } },
      DuplicateCheck: { duplicateOf: 'abc' },
    },
    'bad word; duplicate of template abc',
  ],
  ['a check without reasons', { TextCheck: { Payload: { ok: false, reasons: [] } } }, ''],
])('is rejected automatically because of %s', async (_, answers, reason) => {
  const execution = await run(answers);
  expect(stateNames(execution).slice(4)).toEqual(['Reject', 'EmitRejected']);
  expect(reasonOf(execution, 'Reject')).toBe(reason);
});

test.each(['TextCheck', 'ImageCheck', 'CopyMedia', 'DeletePublicMedia'])('%s is repeated after an error', async (state) => {
  for (const error of ['HandlerError', 'Sandbox.Timedout', 'States.Timeout']) {
    let count = 0;
    const handler: TaskHandler = (call) => {
      if (call.state === 'MarkPublished' && state === 'DeletePublicMedia') throw failed('Simulated');
      if (call.state !== state) return DEFAULTS[call.state];
      count += 1;
      if (count === 1) throw failed(error);
      return DEFAULTS[state];
    };
    expect((await simulate(PUBLISH_TEMPLATE, submission(), handler)).status).toBe('SUCCEEDED');
    expect(count).toBe(2);
  }
});

test('waits longer for images that are not resized yet', async () => {
  let count = 0;
  const execution = await simulate(PUBLISH_TEMPLATE, submission(), ({ state }) => {
    if (state !== 'ImageCheck') return DEFAULTS[state];
    count += 1;
    if (count <= 6) throw failed('NotReady');
    return DEFAULTS[state];
  });
  expect(count).toBe(7);
  expect(stateNames(execution)).toContain('EmitPublished');
});

test.each(['TextCheck', 'ImageCheck', 'DuplicateCheck'])('returns to the queue when %s fails', async (state) => {
  const execution = await run({ [state]: failed() });
  expect(stateNames(execution).at(-1)).toBe('ReturnToQueue');
  expect(execution.status).toBe('SUCCEEDED');
});

test('an admin can reject with a reason', async () => {
  const execution = await run({ QueueForReview: { decision: 'reject', reason: 'off topic' } });
  expect(stateNames(execution).slice(-2)).toEqual(['Reject', 'EmitRejected']);
  expect(reasonOf(execution, 'Reject')).toBe('off topic');
});

test.each([
  ['nobody reviews it in time', failed('States.Timeout')],
  ['the decision is unknown', { decision: 'maybe' }],
])('returns to the queue when %s', async (_, answer) => {
  const execution = await run({ QueueForReview: answer });
  expect(stateNames(execution).at(-1)).toBe('ReturnToQueue');
  expect(stateNames(execution)).not.toContain('MarkPublished');
});

describe('compensation', () => {
  test.each(['CopyMedia', 'MarkPublished'])('undoes the publication when %s fails', async (state) => {
    const execution = await run({ [state]: failed('Simulated') });
    expect(stateNames(execution).slice(-3)).toEqual(['UndoPublication', 'DeletePublicMedia', 'EmitRejected']);
    expect(reasonOf(execution, 'UndoPublication')).toBe('publication failed: Simulated');
    expect(execution.calls.find(({ state: name }) => name === 'UndoPublication')!.args.MessageBody.command).toBe('Reject');
  });

  test('keeps the media when the publication went through after all', async () => {
    const execution = await run({ MarkPublished: failed('States.Timeout'), UndoPublication: { status: 'published' } });
    expect(stateNames(execution).at(-1)).toBe('UndoPublication');
    expect(stateNames(execution)).not.toContain('DeletePublicMedia');
  });
});

test('a lost event does not stop the publication', async () => {
  const execution = await run({ EmitSubmitted: failed(), EmitPublished: failed() });
  expect(execution.status).toBe('SUCCEEDED');
  expect(stateNames(execution)).toContain('MarkPublished');
});

test('ends cleanly when the submission cannot be returned', async () => {
  const execution = await run({ QueueForReview: failed('NotInReview'), ReturnToQueue: failed('States.Timeout') });
  expect(execution.status).toBe('SUCCEEDED');
  const { args } = execution.calls.find(({ state }) => state === 'ReturnToQueue')!;
  expect(args.MessageBody.payload).toEqual({ submissionId: SUBMISSION_ID, attempt: 1 });
});
