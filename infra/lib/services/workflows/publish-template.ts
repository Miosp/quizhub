import { catchAll, emitEvent, invokeLambda, jsonata, serviceCommand } from './tasks';

const LIBRARY_EVENT_SOURCE = 'quizhub.library';
const COMMAND_TIMEOUT_SECONDS = 300;
const REVIEW_TIMEOUT_SECONDS = 7200;
const NOT_READY_RETRY = { ErrorEquals: ['NotReady'], IntervalSeconds: 5, MaxAttempts: 6, BackoffRate: 2 };

export interface PublishTemplateProps {
  readonly eventBusName: string;
  readonly libraryQueueUrl: string;
  readonly textCheckArn: string;
  readonly imageCheckArn: string;
  readonly copyMediaArn: string;
  readonly deletePublicMediaArn: string;
}

/** Automated checks, review by an admin, publication with compensation. */
export const publishTemplateDefinition = (props: PublishTemplateProps) => {
  const command = (name: string, payload: Record<string, unknown> = {}, timeoutSeconds = COMMAND_TIMEOUT_SECONDS) =>
    serviceCommand(
      props.libraryQueueUrl,
      name,
      { submissionId: jsonata('$submissionId'), ...payload },
      timeoutSeconds,
    );

  // Events only feed the activity log, so a lost one never stops the publication.
  const emit = (detailType: string, next: string, detail: Record<string, unknown> = {}) => ({
    ...emitEvent(props.eventBusName, LIBRARY_EVENT_SOURCE, detailType, {
      submissionId: jsonata('$submissionId'),
      attempt: jsonata('$attempt'),
      ...detail,
    }),
    Catch: [catchAll(next)],
    Next: next,
  });

  const imageCheck = invokeLambda(props.imageCheckArn, { imageKeys: jsonata('$states.input.imageKeys') });

  const undoPublication = catchAll('UndoPublication', {
    rejectReason: jsonata("'publication failed: ' & $states.errorOutput.Error"),
  });

  return {
    QueryLanguage: 'JSONata',
    StartAt: 'ReadSubmission',
    States: {
      ReadSubmission: {
        Type: 'Pass',
        Assign: {
          submissionId: jsonata('$states.input.submissionId'),
          attempt: jsonata('$states.input.attempt'),
          skipChecks: jsonata('$states.input.skipChecks'),
          imageKeys: jsonata('$states.input.imageKeys'),
          texts: jsonata('$states.input.texts'),
          rejectReason: jsonata("''"),
        },
        Output: {},
        Next: 'EmitSubmitted',
      },
      EmitSubmitted: emit('TemplateSubmitted', 'AreChecksNeeded'),
      AreChecksNeeded: {
        Type: 'Choice',
        Choices: [{ Condition: jsonata('$skipChecks = true'), Next: 'QueueForReview' }],
        Default: 'Checks',
      },
      Checks: {
        Type: 'Parallel',
        Arguments: { texts: jsonata('$texts'), imageKeys: jsonata('$imageKeys') },
        Branches: [
          {
            StartAt: 'TextCheck',
            States: {
              TextCheck: {
                ...invokeLambda(props.textCheckArn, { texts: jsonata('$states.input.texts') }),
                End: true,
              },
            },
          },
          {
            StartAt: 'ImageCheck',
            States: {
              ImageCheck: {
                ...imageCheck,
                Retry: [NOT_READY_RETRY, ...(imageCheck.Retry as object[])],
                End: true,
              },
            },
          },
          {
            StartAt: 'DuplicateCheck',
            States: { DuplicateCheck: { ...command('DuplicateCheck'), End: true } },
          },
        ],
        Assign: {
          rejectReason: jsonata(
            `$join([
              $states.result[0].ok = true ? [] : $states.result[0].reasons,
              $states.result[1].ok = true ? [] : $states.result[1].reasons,
              $exists($states.result[2].duplicateOf) and $states.result[2].duplicateOf != null
                ? 'duplicate of template ' & $states.result[2].duplicateOf : []
            ], '; ')`,
          ),
          passed: jsonata(
            `$states.result[0].ok = true and $states.result[1].ok = true
              and ($not($exists($states.result[2].duplicateOf)) or $states.result[2].duplicateOf = null)`,
          ),
        },
        Output: {},
        Catch: [catchAll('ReturnToQueue')],
        Next: 'DidChecksPass',
      },
      DidChecksPass: {
        Type: 'Choice',
        Choices: [{ Condition: jsonata('$passed'), Next: 'QueueForReview' }],
        Default: 'Reject',
      },
      QueueForReview: {
        ...command('QueueForReview', { attempt: jsonata('$attempt') }, REVIEW_TIMEOUT_SECONDS),
        Assign: {
          decision: jsonata('$states.result.decision'),
          rejectReason: jsonata("$exists($states.result.reason) ? $string($states.result.reason) : ''"),
        },
        Output: {},
        Catch: [catchAll('ReturnToQueue')],
        Next: 'IsApproved',
      },
      IsApproved: {
        Type: 'Choice',
        Choices: [
          { Condition: jsonata("$decision = 'approve'"), Next: 'CopyMedia' },
          { Condition: jsonata("$decision = 'reject'"), Next: 'Reject' },
        ],
        Default: 'ReturnToQueue',
      },
      Reject: {
        ...command('Reject', { reason: jsonata('$rejectReason') }),
        Output: {},
        Catch: [catchAll('ReturnToQueue')],
        Next: 'EmitRejected',
      },
      EmitRejected: emit('TemplateRejected', 'Done', { reason: jsonata('$rejectReason') }),
      CopyMedia: {
        ...invokeLambda(props.copyMediaArn, { templateId: jsonata('$submissionId'), imageKeys: jsonata('$imageKeys') }),
        Output: {},
        Catch: [undoPublication],
        Next: 'MarkPublished',
      },
      MarkPublished: {
        ...command('MarkPublished'),
        Output: {},
        Catch: [undoPublication],
        Next: 'EmitPublished',
      },
      EmitPublished: emit('TemplatePublished', 'Done', { templateId: jsonata('$submissionId') }),
      UndoPublication: {
        ...command('Reject', { reason: jsonata('$rejectReason') }),
        Assign: { undone: jsonata("$states.result.status != 'published'") },
        Output: {},
        Catch: [catchAll('ReturnToQueue')],
        Next: 'WasUndone',
      },
      // A timed out MarkPublished may have been committed; then the template stays published with its media.
      WasUndone: {
        Type: 'Choice',
        Choices: [{ Condition: jsonata('$undone'), Next: 'DeletePublicMedia' }],
        Default: 'Done',
      },
      DeletePublicMedia: {
        ...invokeLambda(props.deletePublicMediaArn, { templateId: jsonata('$submissionId') }),
        Output: {},
        Next: 'EmitRejected',
      },
      // The submission stays in review then, where an admin can still decide.
      ReturnToQueue: {
        ...command('ReturnToQueue', { attempt: jsonata('$attempt') }),
        Output: {},
        Catch: [catchAll('Done')],
        Next: 'Done',
      },
      Done: { Type: 'Succeed' },
    },
  };
};
