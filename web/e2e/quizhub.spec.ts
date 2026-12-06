import { devices, expect, test, type Browser, type Page } from '@playwright/test';

/** Subject of the local issuer's host. */
const HOST_ID = '11111111-1111-4111-8111-111111111111';
const PHONE = devices['Pixel 7'];

async function signIn(page: Page, user: 'host' | 'admin', path: string) {
	await page.goto(path);
	await page.getByRole('link', { name: `Sign in as ${user}` }).click();
	await expect(page).toHaveURL(new RegExp(`${path}$`));
}

/** Fails the test on script errors and on violations of the content security policy. */
function watch(page: Page): string[] {
	const problems: string[] = [];
	page.on('pageerror', (error) => problems.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error' && /content security policy|hydrat/i.test(message.text())) problems.push(message.text());
	});
	return problems;
}

async function createQuiz(page: Page, title: string) {
	await page.goto('/host');
	await page.getByLabel('Title').fill(title);
	await page.getByRole('button', { name: 'Create quiz' }).click();
	await expect(page.getByRole('heading', { name: 'Edit quiz' })).toBeVisible();
	for (const [number, question] of ['First question?', 'Second question?'].entries()) {
		await page.getByRole('button', { name: 'Add question' }).click();
		const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: `Question ${number + 1}` }) });
		await card.getByLabel('Text').fill(question);
		await card.getByRole('textbox', { name: 'Option 1' }).fill('Right');
		await card.getByRole('textbox', { name: 'Option 2' }).fill('Wrong');
		await card.getByRole('button', { name: 'Add option' }).click();
		await card.getByRole('textbox', { name: 'Option 3' }).fill('Also wrong');
	}
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByText('Saved', { exact: true })).toBeVisible();
	await page.reload();
	await expect(page.getByLabel('Text').nth(1)).toHaveValue('Second question?');
}

async function join(browser: Browser, pin: string, nickname: string, byLink: boolean): Promise<Page> {
	const page = await (await browser.newContext({ ...PHONE })).newPage();
	if (byLink) {
		await page.goto(`/join/${pin}`);
	} else {
		await page.goto('/');
		await page.getByLabel('Game PIN').fill(`${pin.slice(0, 3)} ${pin.slice(3)}`);
		await page.getByRole('button', { name: 'Continue' }).click();
	}
	await page.getByLabel('Nickname').fill(nickname);
	await page.getByRole('button', { name: 'Join the game' }).click();
	await expect(page.getByText('You are in.')).toBeVisible();
	await expect(page.getByText('local / task local')).toBeVisible();
	return page;
}

test('a host runs a game with two players', async ({ page: host, browser }) => {
	const problems = watch(host);
	const title = `Game ${Date.now()}`;
	await signIn(host, 'host', '/host');
	await createQuiz(host, title);

	await host.goto('/host');
	await host.getByRole('button', { name: `Play ${title}` }).click();
	await expect(host.getByRole('img', { name: /QR code/ })).toBeVisible();
	const pin = (await host.getByText(/^Game PIN\s*\d{6}$/).innerText()).replace(/\D/g, '');

	const ann = await join(browser, pin, 'Ann', true);
	const bob = await join(browser, pin, 'Bob', false);
	const phoneProblems = [...watch(ann), ...watch(bob)];
	await expect(host.getByText(/^2 of \d+ players$/)).toBeVisible();

	await host.getByRole('button', { name: 'Prepare' }).click();
	await host.getByRole('button', { name: 'Start' }).click();

	for (const [index, question] of ['First question?', 'Second question?'].entries()) {
		await expect(ann.getByRole('heading', { name: question })).toBeVisible();
		await expect(bob.getByRole('heading', { name: question })).toBeVisible();
		expect(await ann.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
		await ann.getByRole('button', { name: 'A Right' }).click();
		await bob.getByRole('button', { name: 'B Wrong' }).click();
		await expect(ann.getByText('Answer received.')).toBeVisible();
		await expect(ann.getByRole('button', { name: 'B Wrong' })).toBeDisabled();
		await expect(bob.getByText('Answer received.')).toBeVisible();
		await expect(host.getByText('2 of 2 answered')).toBeVisible();
		await host.getByRole('button', { name: 'Skip to the answer' }).click();

		await expect(ann.getByRole('heading', { name: 'Correct' })).toBeVisible();
		await expect(bob.getByRole('heading', { name: 'Wrong' })).toBeVisible();
		await expect(host.getByRole('region', { name: 'Leaderboard' }).getByRole('listitem').first()).toContainText('Ann');
		await host.getByRole('button', { name: index === 0 ? 'Skip to the next question' : 'Skip to the result' }).click();
	}

	await expect(ann.getByRole('heading', { name: 'Game over' })).toBeVisible();
	const ranking = host.getByRole('region', { name: 'Final result' }).getByRole('listitem');
	await expect(ranking).toHaveCount(2);
	await expect(ranking.nth(0)).toContainText('Ann');
	await expect(ranking.nth(1)).toContainText('Bob');
	await expect(ranking.nth(1)).toContainText('0');
	expect(Number((await ranking.nth(0).innerText()).match(/\d+$/)?.[0])).toBeGreaterThan(500);
	expect([...problems, ...phoneProblems]).toEqual([]);
});

test('a player survives lost connections and reloads', async ({ page: host, browser }) => {
	const title = `Offline ${Date.now()}`;
	await signIn(host, 'host', '/host');
	await createQuiz(host, title);
	await host.goto('/host');
	await host.getByRole('button', { name: `Play ${title}` }).click();
	const pin = (await host.getByText(/^Game PIN\s*\d{6}$/).innerText()).replace(/\D/g, '');
	const ann = await join(browser, pin, 'Ann', true);

	// Joining again from the same phone does not add a player.
	await ann.goto(`/join/${pin}`);
	await ann.getByLabel('Nickname').fill('Other');
	await ann.getByRole('button', { name: 'Join the game' }).click();
	await expect(ann.getByText('Ann', { exact: true })).toBeVisible();
	await expect(host.getByText(/^1 of \d+ players$/)).toBeVisible();

	await ann.context().setOffline(true);
	await expect(ann.getByText('Connection lost.')).toBeVisible();
	await host.getByRole('button', { name: 'Prepare' }).click();
	await host.getByRole('button', { name: 'Start' }).click();
	await ann.context().setOffline(false);
	await expect(ann.getByRole('heading', { name: 'First question?' })).toBeVisible();
	await expect(ann.getByText('Connection lost.')).toBeHidden();
	await ann.reload();
	await ann.getByRole('button', { name: 'A Right' }).click();
	await expect(ann.getByText('Answer received.')).toBeVisible();
	await host.getByRole('button', { name: 'Skip to the answer' }).click();
	await host.getByRole('button', { name: 'Skip to the next question' }).click();
	await expect(ann.getByRole('heading', { name: 'Second question?' })).toBeVisible();
});

test('a template goes through moderation into the marketplace', async ({ page: host, browser }) => {
	const problems = watch(host);
	const title = `Template ${Date.now()}`;
	await signIn(host, 'host', '/host');
	await createQuiz(host, title);

	// The free plan allows too few publications per month for repeated runs.
	const admin = await (await browser.newContext()).newPage();
	await signIn(admin, 'admin', '/admin');
	await admin.getByLabel('Host ID').fill(HOST_ID);
	await admin.getByLabel('Plan', { exact: true }).fill('pro');
	await admin.getByRole('button', { name: 'Change plan' }).click();
	await expect(admin.getByText('Plan changed.')).toBeVisible();

	await host.goto('/host');
	await expect(host.getByText('Plan pro')).toBeVisible();
	await host.getByRole('link', { name: `Publish ${title}` }).click();
	await host.getByLabel('Description').fill('An end-to-end template');
	await host.getByRole('button', { name: 'Submit for review' }).click();
	await expect(host.getByRole('heading', { name: 'Publications' })).toBeVisible();
	await expect(host.getByRole('listitem').filter({ hasText: title })).toContainText('Waiting for an admin');

	await admin.reload();
	await admin.getByRole('button', { name: `Approve ${title}` }).click();
	await expect(admin.getByText('Approved.')).toBeVisible();
	await expect(admin.getByRole('button', { name: `Approve ${title}` })).toBeHidden();

	await host.reload();
	await expect(host.getByRole('listitem').filter({ hasText: title })).toContainText('Published');

	const visitor = await (await browser.newContext()).newPage();
	await visitor.goto('/marketplace');
	await visitor.getByLabel('Search by title').fill(title);
	await visitor.getByRole('button', { name: 'Search' }).click();
	await visitor.getByRole('link', { name: title }).click();
	await expect(visitor.getByRole('heading', { name: '1. First question?' })).toBeVisible();
	await visitor.getByRole('button', { name: 'Use template' }).click();
	await visitor.getByRole('link', { name: 'Sign in as host' }).click();
	await expect(visitor.getByRole('heading', { name: title })).toBeVisible();
	await visitor.getByRole('radio', { name: '4' }).check();
	await visitor.getByRole('button', { name: 'Rate' }).click();
	await expect(visitor.getByText('Rated 4 of 5.')).toBeVisible();
	await visitor.getByRole('button', { name: 'Use template' }).click();
	await expect(visitor.getByRole('heading', { name: 'Edit quiz' })).toBeVisible();
	await expect(visitor.getByLabel('Title')).toHaveValue(title);

	// A second submission is rejected, and the author sees why.
	const copyUrl = visitor.url();
	await host.goto(`${copyUrl}/publish`);
	await host.getByLabel('Description').fill('The same again');
	await host.getByRole('button', { name: 'Submit for review' }).click();
	await expect(host.getByRole('heading', { name: 'Publications' })).toBeVisible();
	await admin.reload();
	await admin.getByLabel(`Reason for rejecting ${title}`).fill('Already published');
	await admin.getByRole('button', { name: `Reject ${title}` }).click();
	await expect(admin.getByText('Rejected.')).toBeVisible();
	await host.reload();
	const rejected = host.getByRole('listitem').filter({ hasText: title }).filter({ hasText: 'Rejected' });
	await expect(rejected).toContainText('Reason: Already published');
	expect(problems).toEqual([]);
});

test('admin pages are closed to hosts, and their panels fail on their own', async ({ page, browser }) => {
	await signIn(page, 'host', '/host');
	expect((await page.goto('/admin'))?.status()).toBe(403);
	expect((await page.goto('/admin/config'))?.status()).toBe(403);

	const admin = await (await browser.newContext()).newPage();
	await signIn(admin, 'admin', '/admin');
	await admin.getByRole('link', { name: 'Activity' }).click();
	await expect(admin.getByRole('heading', { name: 'Activity' })).toBeVisible();
	await expect(admin.getByText('This panel could not be loaded')).toHaveCount(0);
});

test('new users start on the sign-up page and return signed in', async ({ page }) => {
	await page.goto('/marketplace');
	await page.getByRole('link', { name: 'Create account' }).click();
	await expect(page).toHaveURL(/\/signup\?/);
	await page.getByRole('link', { name: 'Sign in as host' }).click();
	await expect(page).toHaveURL(/localhost:\d+\/marketplace$/);
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
});

test('sign-in and sign-out cannot be forged', async ({ page, request }) => {
	for (const path of ['/auth/callback', '/auth/callback?code=x&state=y']) expect((await page.goto(path))?.status()).toBe(400);
	await page.goto('/auth/login?returnTo=//evil.example');
	await page.getByRole('link', { name: 'Sign in as host' }).click();
	await expect(page).toHaveURL(/localhost:\d+\/host$/);

	const forged = await request.post('/auth/logout', { headers: { origin: 'https://evil.example' } });
	expect(forged.status()).toBe(403);
	await page.reload();
	await expect(page.getByRole('heading', { name: 'My quizzes' })).toBeVisible();

	const cookie = (await page.context().cookies()).find(({ name }) => name.endsWith('quizhub-session'));
	expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();

	// A copy of the cookie is worthless after signing out.
	await page.context().addCookies([cookie!]);
	await page.goto('/host');
	await expect(page.getByRole('link', { name: 'Sign in as host' })).toBeVisible();
});
