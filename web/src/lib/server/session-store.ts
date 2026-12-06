import { createHash } from 'node:crypto';
import {
	ConditionalCheckFailedException,
	DeleteItemCommand,
	GetItemCommand,
	PutItemCommand,
	UpdateItemCommand,
	type AttributeValue,
	type DynamoDBClient
} from '@aws-sdk/client-dynamodb';

export interface StoredSession {
	hostId: string;
	email: string;
	accessToken: string;
	accessExpiresAt: number;
	refreshToken: string;
	expiresAt: number;
}

export type RenewedTokens = Pick<StoredSession, 'accessToken' | 'accessExpiresAt' | 'refreshToken'>;

export interface SessionStore {
	create(id: string, session: StoredSession): Promise<void>;
	get(id: string): Promise<StoredSession | null>;
	delete(id: string): Promise<void>;
	/** Returns false if the session has been deleted meanwhile. */
	renew(id: string, tokens: RenewedTokens): Promise<boolean>;
	/** Returns the current session if this caller may refresh it, null if another one is doing so. */
	lockRefresh(id: string, now: number, lockMs: number): Promise<StoredSession | null>;
	unlockRefresh(id: string): Promise<void>;
}

/** Only a hash of the session ID is stored, so table contents cannot be used as cookies. */
const key = (id: string) => ({
	pk: { S: `SESSION#${createHash('sha256').update(id).digest('hex')}` }
});

const text = (value: string): AttributeValue => ({ S: value });
const number = (value: number): AttributeValue => ({ N: String(value) });

function decode(item: Record<string, AttributeValue>): StoredSession {
	return {
		hostId: item.hostId?.S ?? '',
		email: item.email?.S ?? '',
		accessToken: item.accessToken?.S ?? '',
		accessExpiresAt: Number(item.accessExpiresAt?.N ?? 0),
		refreshToken: item.refreshToken?.S ?? '',
		expiresAt: Number(item.expiresAt?.N ?? 0)
	};
}

/** Maps a failed condition to `fallback`. */
async function conditional<T>(operation: Promise<T>, fallback: T): Promise<T> {
	try {
		return await operation;
	} catch (error) {
		if (error instanceof ConditionalCheckFailedException) return fallback;
		throw error;
	}
}

export class DynamoSessionStore implements SessionStore {
	constructor(
		private readonly client: DynamoDBClient,
		private readonly table: string
	) {}

	async create(id: string, session: StoredSession): Promise<void> {
		await this.client.send(
			new PutItemCommand({
				TableName: this.table,
				Item: {
					...key(id),
					hostId: text(session.hostId),
					email: text(session.email),
					accessToken: text(session.accessToken),
					accessExpiresAt: number(session.accessExpiresAt),
					refreshToken: text(session.refreshToken),
					expiresAt: number(session.expiresAt),
					ttl: number(Math.ceil(session.expiresAt / 1000))
				},
				ConditionExpression: 'attribute_not_exists(pk)'
			})
		);
	}

	async get(id: string): Promise<StoredSession | null> {
		const { Item } = await this.client.send(
			new GetItemCommand({ TableName: this.table, Key: key(id), ConsistentRead: true })
		);
		return Item ? decode(Item) : null;
	}

	async delete(id: string): Promise<void> {
		await this.client.send(new DeleteItemCommand({ TableName: this.table, Key: key(id) }));
	}

	renew(id: string, tokens: RenewedTokens): Promise<boolean> {
		const update = this.client.send(
			new UpdateItemCommand({
				TableName: this.table,
				Key: key(id),
				UpdateExpression:
					'SET accessToken = :access, accessExpiresAt = :expires, refreshToken = :refresh REMOVE refreshLockedUntil',
				ConditionExpression: 'attribute_exists(pk)',
				ExpressionAttributeValues: {
					':access': text(tokens.accessToken),
					':expires': number(tokens.accessExpiresAt),
					':refresh': text(tokens.refreshToken)
				}
			})
		);
		return conditional(
			update.then(() => true),
			false
		);
	}

	lockRefresh(id: string, now: number, lockMs: number): Promise<StoredSession | null> {
		const update = this.client.send(
			new UpdateItemCommand({
				TableName: this.table,
				Key: key(id),
				UpdateExpression: 'SET refreshLockedUntil = :until',
				ConditionExpression:
					'attribute_exists(pk) AND (attribute_not_exists(refreshLockedUntil) OR refreshLockedUntil < :now)',
				ExpressionAttributeValues: { ':until': number(now + lockMs), ':now': number(now) },
				ReturnValues: 'ALL_NEW'
			})
		);
		return conditional(
			update.then(({ Attributes }) => (Attributes ? decode(Attributes) : null)),
			null
		);
	}

	async unlockRefresh(id: string): Promise<void> {
		await conditional(
			this.client
				.send(
					new UpdateItemCommand({
						TableName: this.table,
						Key: key(id),
						UpdateExpression: 'REMOVE refreshLockedUntil',
						ConditionExpression: 'attribute_exists(pk)'
					})
				)
				.then(() => undefined),
			undefined
		);
	}
}
