export interface FlagValue {
	name: string;
	enabled: boolean;
}

interface FlagDocument {
	values: Record<string, { enabled?: boolean }>;
}

function parse(content: string): FlagDocument | null {
	try {
		const document = JSON.parse(content) as Partial<FlagDocument> | null;
		return document && typeof document.values === 'object' && document.values !== null ? (document as FlagDocument) : null;
	} catch {
		return null;
	}
}

/** Flags in an AppConfig feature-flag document; empty if it is not one. */
export function readFlags(content: string): FlagValue[] {
	return Object.entries(parse(content)?.values ?? {}).map(([name, value]) => ({ name, enabled: value.enabled === true }));
}

export function setFlag(content: string, name: string, enabled: boolean): string {
	const document = parse(content);
	const value = document?.values[name];
	if (!document || !value) return content;
	value.enabled = enabled;
	return JSON.stringify(document, null, 2);
}
