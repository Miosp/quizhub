import type { Panel } from '#lib/panel.ts';

/** Runs the queries of one panel, so that a failure only affects that panel. */
export async function panel<T>(query: () => Promise<T>): Promise<Panel<T>> {
	try {
		return { state: 'ready', data: await query() };
	} catch (cause) {
		const name = cause instanceof Error ? cause.name : 'unknown';
		console.error('admin panel failed:', name, cause instanceof Error ? cause.message : '');
		return { state: 'failed', reason: name };
	}
}
