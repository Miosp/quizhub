/** Creates the local DynamoDB tables that do not exist yet. Existing tables keep their data. */
import { pathToFileURL } from 'node:url';
import { CreateTableCommand, DynamoDBClient, ResourceInUseException, type KeyType } from '@aws-sdk/client-dynamodb';

export const TABLES = { game: 'game', sessions: 'sessions', activity: 'activity' };

const KEYS: Record<string, string[]> = {
	[TABLES.game]: ['pk', 'sk'],
	[TABLES.sessions]: ['pk'],
	[TABLES.activity]: ['pk', 'sk']
};
const KEY_TYPES: KeyType[] = ['HASH', 'RANGE'];

export async function createTables(endpoint: string): Promise<void> {
	const client = new DynamoDBClient({
		endpoint,
		region: 'eu-central-1',
		credentials: { accessKeyId: 'local', secretAccessKey: 'local' }
	});
	for (const [table, keys] of Object.entries(KEYS)) {
		try {
			await client.send(
				new CreateTableCommand({
					TableName: table,
					BillingMode: 'PAY_PER_REQUEST',
					AttributeDefinitions: keys.map((name) => ({ AttributeName: name, AttributeType: 'S' })),
					KeySchema: keys.map((name, index) => ({ AttributeName: name, KeyType: KEY_TYPES[index] }))
				})
			);
		} catch (error) {
			if (!(error instanceof ResourceInUseException)) throw error;
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await createTables(process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000');
}
