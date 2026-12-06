import { defineConfig } from '@playwright/test';

/** Runs against `npm run local -- --built`, which has to be running. */
export default defineConfig({
	testDir: 'e2e',
	workers: 1,
	timeout: 120_000,
	expect: { timeout: 15_000 },
	use: {
		baseURL: process.env.BASE_URL ?? 'http://localhost:3000',
		trace: 'retain-on-failure',
		launchOptions: { executablePath: process.env.CHROMIUM_PATH }
	}
});
