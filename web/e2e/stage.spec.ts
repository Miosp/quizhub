import { expect, test } from '@playwright/test';
import { createQuiz, join, openGame, signIn } from './helpers';

const PROJECTOR = { width: 1280, height: 720 };
const NARROW_PHONE = { width: 360, height: 780 };
const LONGEST_NICKNAME = 'Maksymilian Kowalski';
const ZONE_LABEL = 'eu-central-1b / task 3f2a';

test('phones and the projector show the whole game without scrolling', async ({ page: host, browser }) => {
	await host.setViewportSize(PROJECTOR);
	const title = `Stage ${Date.now()}`;
	await signIn(host, 'host', '/host');
	await createQuiz(host, title);
	const pin = await openGame(host, title);

	const phone = await join(browser, pin, LONGEST_NICKNAME, true);
	await phone.setViewportSize(NARROW_PHONE);
	await host.getByRole('button', { name: 'Prepare' }).click();
	await host.getByRole('button', { name: 'Start' }).click();
	await expect(phone.getByRole('heading', { name: 'First question?' })).toBeVisible();
	// The label is longer on AWS than on a local machine.
	const header = await phone.evaluate((label) => {
		document.querySelector('.chip')!.textContent = label;
		return {
			overflow: document.documentElement.scrollWidth - window.innerWidth,
			height: document.querySelector('header')!.getBoundingClientRect().height
		};
	}, ZONE_LABEL);
	expect(header.overflow).toBe(0);
	expect(header.height).toBeLessThan(80);

	const latecomer = await (await browser.newContext()).newPage();
	await latecomer.goto(`/join/${pin}`);
	await expect(latecomer.getByText('The game has already started.')).toBeVisible();
	await expect(latecomer.getByLabel('Nickname')).toHaveCount(0);

	await phone.getByRole('button', { name: 'A Right' }).click();
	await host.getByRole('button', { name: 'Skip to the answer' }).click();
	const ranking = host.getByRole('region', { name: 'Leaderboard' }).getByRole('listitem');
	await expect(ranking.last()).toBeInViewport({ ratio: 1 });
	await expect(host.getByRole('button', { name: 'Skip to the next question' })).toBeInViewport({ ratio: 1 });
});

test('a start that got lost can be repeated', async ({ page: host }) => {
	const title = `Lost start ${Date.now()}`;
	await signIn(host, 'host', '/host');
	await createQuiz(host, title);
	await openGame(host, title);
	await host.route('**/api/host/games/*', async (route) => {
		if (route.request().method() !== 'GET') return route.fulfill({ status: 204 });
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), prepared: true, startRequested: true } });
	});

	await expect(host.getByRole('button', { name: 'Starting' })).toBeDisabled();
	const again = host.getByRole('button', { name: 'Start again' });
	await expect(again).toBeEnabled();
	const repeated = host.waitForRequest((request) => request.method() === 'POST');
	await again.click();
	expect((await repeated).postDataJSON()).toEqual({ action: 'start' });
	await host.unrouteAll({ behavior: 'ignoreErrors' });
});
