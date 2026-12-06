import { app } from '#lib/server/app.ts';
import { qrCode } from '#lib/server/qr.ts';
import { loaded, requireSession } from '#lib/server/responses.ts';

export async function load({ locals, params }) {
	const host = await loaded(app.game.hostView(requireSession(locals).accessToken, params.id), {
		notFound: 'There is no such game, or it has expired.'
	});
	const joinUrl = host.state === 'ready' ? `${app.config.origin}/join/${host.data.pin}` : '';
	return { gameId: params.id, host, joinUrl, qr: qrCode(joinUrl) };
}
