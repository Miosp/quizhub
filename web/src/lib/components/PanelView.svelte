<script lang="ts" generics="T">
	import type { Snippet } from 'svelte';
	import type { Panel } from '#lib/panel.ts';

	/** One admin panel. It loads and fails on its own, and keeps its content while it is refreshed. */
	let { title, panel, children }: { title: string; panel: Promise<Panel<T>>; children: Snippet<[T]> } = $props();

	let result = $state.raw<Panel<T> | null>(null);
	/** Stays when a refresh fails, because the content can hold a form that somebody is filling in. */
	let content = $state.raw<{ data: T } | null>(null);

	$effect(() => {
		let outdated = false;
		const show = (next: Panel<T>) => {
			if (outdated) return;
			result = next;
			if (next.state === 'ready') content = { data: next.data };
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
	{:else if result.state === 'failed'}
		<p class="notice bad">This panel could not be loaded ({result.reason}).</p>
	{/if}
	{#if content}{@render children(content.data)}{/if}
</section>
