import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { NO_SUCH_PIN, actionFailure, formText } from '#lib/server/responses.ts';

export const actions = {
	default: async ({ request }) => {
		const pin = formText(await request.formData(), 'pin').replace(/\s/g, '');
		try {
			await app.game.findByPin(pin);
		} catch (cause) {
			return actionFailure(cause, { notFound: NO_SUCH_PIN });
		}
		redirect(303, `/join/${pin}`);
	}
};
