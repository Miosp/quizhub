const LOCAL = 'local';
const SHORT_TASK_ID_LENGTH = 4;
const METADATA_TIMEOUT_MS = 2000;

export interface TaskIdentity {
	zone: string;
	task: string;
}

export function parseTaskMetadata(metadata: unknown): TaskIdentity {
	const { AvailabilityZone, TaskARN } = (metadata ?? {}) as Record<string, unknown>;
	const taskId = typeof TaskARN === 'string' ? (TaskARN.split('/').at(-1) ?? '') : '';
	return {
		zone: typeof AvailabilityZone === 'string' ? AvailabilityZone : LOCAL,
		task: taskId.slice(0, SHORT_TASK_ID_LENGTH) || LOCAL
	};
}

/** Reads the ECS task metadata endpoint; falls back to `local` outside ECS. */
export async function detectIdentity(metadataUri = process.env.ECS_CONTAINER_METADATA_URI_V4): Promise<TaskIdentity> {
	if (!metadataUri) return { zone: LOCAL, task: LOCAL };
	try {
		const response = await fetch(`${metadataUri}/task`, { signal: AbortSignal.timeout(METADATA_TIMEOUT_MS) });
		return parseTaskMetadata(await response.json());
	} catch {
		console.warn('task metadata unavailable');
		return { zone: LOCAL, task: LOCAL };
	}
}
