import { REQUEST_TIMEOUT } from '../lib/services/fargate-service';
import { FREEFORM_PROFILES } from '../lib/services/runtime-config';

interface Schema {
  readonly type: string;
  readonly properties: Record<string, Schema & { minimum?: number; maximum?: number }>;
  readonly required: string[];
  readonly additionalProperties: unknown;
}

const PROFILES = Object.entries(FREEFORM_PROFILES) as [string, { content: object; schema: Schema & { $schema: string } }][];

const expectValid = (value: unknown, schema: any, location: string) => {
  if (schema.type === 'object') {
    for (const key of schema.required) expect(Object.keys(value as object)).toContain(key);
    for (const [key, child] of Object.entries(value as object)) {
      const childSchema = schema.properties[key] ?? schema.additionalProperties;
      expect(childSchema).toBeTruthy();
      expectValid(child, childSchema, `${location}.${key}`);
    }
    return;
  }
  expect(typeof value).toBe('number');
  if (schema.type === 'integer') expect(Number.isInteger(value)).toBe(true);
  expect(value).toBeGreaterThanOrEqual(schema.minimum);
  expect(value).toBeLessThanOrEqual(schema.maximum);
};

test.each(PROFILES)('initial content of %s matches its schema', (name, { content, schema }) => {
  expectValid(content, schema, name);
});

test.each(PROFILES)('%s uses the dialect AppConfig supports and rejects unknown settings', (_, { schema }) => {
  expect(schema.$schema).toBe('http://json-schema.org/draft-04/schema#');
  expect(schema.additionalProperties).not.toBe(true);
  expect(schema.additionalProperties).toBeDefined();
});

test.each(['upstream_timeout_ms', 'join_retry_budget_ms'])(
  '%s always ends before the proxy gives up on the request',
  (setting) => {
    const { schema } = Object.fromEntries(PROFILES).resilience;
    expect(schema.properties[setting].maximum).toBeLessThan(REQUEST_TIMEOUT.toMilliseconds());
  },
);
