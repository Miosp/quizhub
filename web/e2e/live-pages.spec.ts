import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers';

const DATA_REQUESTS = '**/__data.json*';
const HOST_ID = '11111111-1111-4111-8111-111111111111';
const UNKNOWN_HOST_ID = '99999999-9999-4999-8999-999999999999';

/** Counts requests for page data from now on. */
function countDataRequests(page: Page): () => number {
	let requests = 0;
	page.on('request', (request) => {
		if (request.url().includes('/__data.json')) requests++;
	});
	return () => requests;
}

async function changePlan(admin: Page, hostId: string) {
	await admin.getByLabel('Host ID').fill(hostId);
	await admin.getByLabel('Plan', { exact: true }).fill('pro');
	await admin.getByRole('button', { name: 'Change plan' }).click();
}

test('a page stays while there is no connection, and follows changes again afterwards', async ({ page, context }) => {
	await page.clock.install();
	await signIn(page, 'admin', '/admin');
	await expect(page.getByRole('heading', { name: 'Moderation' })).toBeVisible();

	await context.setOffline(true);
	for (let round = 0; round < 3; round++) {
		await page.clock.runFor('00:15');
		await page.waitForTimeout(200);
		await expect(page.getByRole('heading', { name: 'Moderation' })).toBeVisible();
	}

	await context.setOffline(false);
	const refreshed = page.waitForResponse(DATA_REQUESTS);
	await page.clock.runFor('00:15');
	expect((await refreshed).ok()).toBe(true);
	await expect(page.getByRole('heading', { name: 'Moderation' })).toBeVisible();
});

test('a page comes back by itself after a failed request for its data', async ({ page }) => {
	await signIn(page, 'admin', '/admin');
	await page.route(DATA_REQUESTS, (route) => route.fulfill({ status: 502 }), { times: 1 });
	const answers = [502, 200].map((status) =>
		page.waitForResponse((response) => response.url().includes('/__data.json') && response.status() === status)
	);
	await changePlan(page, HOST_ID);
	await Promise.all(answers);
	await expect(page.getByRole('heading', { name: 'Moderation' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Change plan' })).toBeEnabled();
});

test('a page that reads the database stops refreshing when nobody uses it', async ({ page }) => {
	await page.clock.install();
	await signIn(page, 'admin', '/admin');
	const requests = countDataRequests(page);
	await page.clock.runFor('00:15');
	await expect.poll(requests).toBeGreaterThan(0);

	await page.clock.fastForward('10:01');
	await page.waitForTimeout(500);
	const before = requests();
	await page.clock.runFor('02:00');
	await page.waitForTimeout(500);
	expect(requests()).toBe(before);

	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect.poll(requests).toBe(before + 1);
});

test('a form shows its result at once and stays locked until the page shows the change', async ({ page }) => {
	await signIn(page, 'admin', '/admin');
	let release = () => {};
	const released = new Promise<void>((resolve) => (release = resolve));
	await page.route(DATA_REQUESTS, async (route) => {
		await released;
		await route.continue();
	});
	await changePlan(page, HOST_ID);
	await expect(page.getByText('Plan changed.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Change plan' })).toBeDisabled();
	release();
	await expect(page.getByRole('button', { name: 'Change plan' })).toBeEnabled();

	// The text of the first change does not stay next to the error of the second.
	await changePlan(page, UNKNOWN_HOST_ID);
	await expect(page.getByRole('alert').getByText('There is no host with this ID.')).toBeVisible();
	await expect(page.getByText('Plan changed.')).toBeHidden();
});
