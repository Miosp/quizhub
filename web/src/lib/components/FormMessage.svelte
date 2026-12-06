<script lang="ts">
	import type { FormStatus } from '#lib/form-status.svelte.ts';

	let { status, fallback = '' }: { status: FormStatus; fallback?: string | undefined } = $props();
	const message = $derived(status.message || fallback);
</script>

<div class="messages">
	<div role="alert">
		{#if message && !status.pending}<p class="notice bad">{message}</p>{/if}
	</div>
	<div role="status">
		{#if status.slow}<p class="notice">Still working. The database may be waking up, which takes up to half a minute.</p>{/if}
	</div>
</div>

<style>
	.messages {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	.messages:not(:has(p)) {
		margin-top: calc(-1 * var(--space));
	}
</style>
