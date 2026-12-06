<script lang="ts" generics="T">
	import type { Snippet } from 'svelte';
	import type { Panel } from '#lib/panel.ts';

	/** One admin panel. It loads and fails on its own, and keeps its content while it is refreshed. */
	let { title, panel, children }: { title: string; panel: Promise<Panel<T>>; children: Snippet<[T]> } = $props();

	let result = $state.raw<Panel<T> | null>(null);

	$effect(() => {
		let outdated = false;
		const show = (next: Panel<T>) => {
			if (!outdated) result = next;
		};
		panel.then(show, () => show({ state: 'failed', reason: 'connection lost' }));
		return () => {
			outdated = true;
		};
	});
</script>

<section class="stack">
	<h2>{title}</h2>
	{#if result === null}
		<p class="muted">Loading</p>
	{:else if result.state === 'ready'}
		{@render children(result.data)}
	{:else}
		<p class="notice bad">This panel could not be loaded ({result.reason}).</p>
	{/if}
</section>
