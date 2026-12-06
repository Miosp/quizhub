import { app } from '#lib/server/app.ts';
import { apiFailure, requireSession } from '#lib/server/responses.ts';
import { parseCommand } from '#lib/server/game-command.ts';

export async function GET({ params, locals }) {
	try {
		return Response.json(await app.game.hostView(requireSession(locals).accessToken, params.id));
	} catch (cause) {
		return apiFailure(cause);
	}
}

export async function POST({ params, locals, request }) {
	const { accessToken } = requireSession(locals);
	const command = parseCommand(await request.json().catch(() => null));
	if (!command) return Response.json({ error: 'bad_request', message: 'Unknown command.' }, { status: 400 });
	try {
		if (command.action === 'prepare') await app.game.prepare(accessToken, params.id);
		else if (command.action === 'start') await app.game.start(accessToken, params.id);
		else await app.game.skip(accessToken, params.id, command.phase, command.questionIndex);
		return new Response(null, { status: 202 });
	} catch (cause) {
		return apiFailure(cause, { repeatable: true });
	}
}
