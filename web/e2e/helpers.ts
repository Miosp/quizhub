import { devices, expect, type Browser, type Page } from '@playwright/test';

const PHONE = devices['Pixel 7'];

export async function signIn(page: Page, user: 'host' | 'admin', path: string) {
	await page.goto(path);
	await page.getByRole('link', { name: `Sign in as ${user}` }).click();
	await expect(page).toHaveURL(new RegExp(`${path}$`));
}

/** Fails the test on script errors and on violations of the content security policy. */
export function watch(page: Page): string[] {
	const problems: string[] = [];
	page.on('pageerror', (error) => problems.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error' && /content security policy|hydrat/i.test(message.text())) problems.push(message.text());
	});
	return problems;
}

export async function createQuiz(page: Page, title: string) {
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

/** Starts a game from the quiz and returns its PIN. */
export async function openGame(host: Page, title: string): Promise<string> {
	await host.goto('/host');
	await host.getByRole('button', { name: `Play ${title}` }).click();
	return (await host.getByText(/^Game PIN\s*\d{6}$/).innerText()).replace(/\D/g, '');
}

export async function join(browser: Browser, pin: string, nickname: string, byLink: boolean): Promise<Page> {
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
