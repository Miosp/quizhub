import { app } from '#lib/server/app.ts';
import { loaded } from '#lib/server/responses.ts';

const MAX_SEARCH_LENGTH = 100;

export async function load({ url }) {
	const search = (url.searchParams.get('q') ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
	return { search, templates: await loaded(app.library.templates(search)) };
}
