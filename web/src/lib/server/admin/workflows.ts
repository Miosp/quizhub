import { GetExecutionHistoryCommand, ListExecutionsCommand, type ExecutionListItem } from '@aws-sdk/client-sfn';
import { aws } from './clients';

const MAX_EXECUTIONS = 10;
const HISTORY_TAIL = 30;

/** State that a running execution is in, from the end of its history. */
async function currentState(executionArn: string): Promise<string | null> {
	const { events = [] } = await aws.stepFunctions.send(
		new GetExecutionHistoryCommand({ executionArn, reverseOrder: true, maxResults: HISTORY_TAIL, includeExecutionData: false })
	);
	return events.find((event) => event.stateEnteredEventDetails)?.stateEnteredEventDetails?.name ?? null;
}

async function describe(execution: ExecutionListItem) {
	const running = execution.status === 'RUNNING' && execution.executionArn !== undefined;
	return {
		name: execution.name ?? '',
		status: execution.status ?? '',
		state: running ? await currentState(execution.executionArn ?? '').catch(() => null) : null,
		startedAt: execution.startDate?.toISOString() ?? null,
		stoppedAt: execution.stopDate?.toISOString() ?? null
	};
}

export async function executions(stateMachineArn: string) {
	const result = await aws.stepFunctions.send(new ListExecutionsCommand({ stateMachineArn, maxResults: MAX_EXECUTIONS }));
	return Promise.all((result.executions ?? []).map(describe));
}
