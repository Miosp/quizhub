import { app } from '#lib/server/app.ts';
import { deferred } from '#lib/server/responses.ts';

const MAX_SEARCH_LENGTH = 100;

export async function load({ url }) {
	const search = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
	return { search, templates: await deferred(app.library.templates(search)) };
}
