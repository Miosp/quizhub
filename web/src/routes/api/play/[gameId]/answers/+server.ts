import { app } from '#lib/server/app.ts';
import { apiFailure } from '#lib/server/responses.ts';

const isIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

export async function POST({ params, request, cookies }) {
	const guestId = app.cookies(cookies).guest;
	if (!guestId) return Response.json({ error: 'unauthorized' }, { status: 401 });
	const { questionIndex, option } = (await request.json().catch(() => null)) ?? {};
	if (!isIndex(questionIndex) || !isIndex(option)) {
		return Response.json({ error: 'bad_request', message: 'Invalid answer.' }, { status: 400 });
	}
	try {
		await app.game.answer(guestId, params.gameId, questionIndex, option);
		return new Response(null, { status: 202 });
	} catch (cause) {
		return apiFailure(cause);
	}
}
