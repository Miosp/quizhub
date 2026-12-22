<script lang="ts">
	import { page } from '$app/state';
	import { autoRefresh, DATABASE_LIMIT_MS } from '#lib/auto-refresh.svelte.ts';

	const RETRY_MS = 3000;

	/** A request that was wrong fails again, but an interruption passes. */
	const temporary = $derived(page.status >= 500);
	autoRefresh(() => (temporary ? RETRY_MS : null), DATABASE_LIMIT_MS);
</script>

<div class="stack">
	{#if temporary}
		<h1>This page could not be loaded</h1>
		<p role="status">Trying again. The page continues by itself.</p>
		<progress aria-label="Waiting for the page"></progress>
		<noscript><p>Reload this page in a few seconds.</p></noscript>
	{:else}
		<p class="muted numeric">Error {page.status}</p>
		<h1>{page.error?.message ?? 'Something went wrong.'}</h1>
	{/if}
	{#if page.status === 401}
		<p><a href="/auth/login" data-sveltekit-reload>Sign in again</a></p>
	{/if}
	<p><a href="/">Back to the start</a></p>
</div>
