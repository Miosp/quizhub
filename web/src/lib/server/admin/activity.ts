import { QueryCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';

const MAX_EVENTS = 100;
export const RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const day = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Days whose events have not expired yet, newest first. */
export function availableDays(now: number): string[] {
	return Array.from({ length: RETENTION_DAYS }, (_, index) => day(now - index * DAY_MS));
}

export async function events(client: DynamoDBClient, table: string, date: string) {
	const { Items = [] } = await client.send(
		new QueryCommand({
			TableName: table,
			KeyConditionExpression: 'pk = :pk',
			ExpressionAttributeValues: { ':pk': { S: `ACTIVITY#${date}` } },
			ScanIndexForward: false,
			Limit: MAX_EVENTS
		})
	);
	return Items.map((item) => ({
		id: item.sk?.S ?? '',
		time: item.time?.S ?? null,
		source: item.source?.S ?? '',
		type: item.detailType?.S ?? '',
		detail: item.detail?.S ?? ''
	}));
}
