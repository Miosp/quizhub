<script lang="ts">
	import { safeRefresh } from '#lib/auto-refresh.svelte.ts';

	const RETRY_MS = 2500;
	const GIVE_UP_AFTER_MS = 32_000;

	/** Loads the data again and settles when it has arrived or failed. */
	let { reload = safeRefresh }: { reload?: () => Promise<unknown> } = $props();

	let gaveUp = $state(false);
	let round = $state(0);

	$effect(() => {
		// Depends on the round, so that "Try again" starts over.
		void round;
		let timer: ReturnType<typeof setTimeout>;
		let stopped = false;
		const deadline = Date.now() + GIVE_UP_AFTER_MS;
		const retry = async () => {
			await reload().catch(() => undefined);
			if (stopped) return;
			if (Date.now() > deadline) gaveUp = true;
			else timer = setTimeout(retry, RETRY_MS);
		};
		timer = setTimeout(retry, RETRY_MS);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	});

	function again() {
		gaveUp = false;
		round++;
	}
</script>

<div class="notice" role="status">
	{#if gaveUp}
		<p>The data is still not available. This is not your connection; the service may be down.</p>
		<p><button type="button" onclick={again}>Try again</button></p>
	{:else}
		<p><strong>The database is waking up.</strong> It pauses when nobody uses it. This takes up to half a minute; the page continues by itself.</p>
		<progress aria-label="Waiting for the database"></progress>
	{/if}
</div>

<noscript>
	<p class="notice">Reload this page in a few seconds.</p>
</noscript>

<style>
	.notice {
		display: grid;
		gap: 0.75rem;
	}
</style>
