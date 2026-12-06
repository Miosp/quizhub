<script lang="ts" generics="T">
	import type { Snippet } from 'svelte';
	import { refreshAll } from '$app/navigation';
	import Waking from './Waking.svelte';
	import type { Deferred, Loaded } from '#lib/types.ts';

	/**
	 * Page data that may still be on its way: the waking notice shows until it is there. While newer data loads, the
	 * last data stays, so that a slow refresh after a form action does not take the page away.
	 */
	let { data, children }: { data: Deferred<T>; children: Snippet<[T]> } = $props();

	const NOT_LOADED = 'The data could not be loaded. Reload the page.';
	/** Longer than any read takes on the server; a stream cut off on the way never settles. */
	const IN_FLIGHT_LIMIT_MS = 10_000;

	type Outcome = Loaded<T> | { state: 'failed'; message: string };

	let arrived = $state.raw<{ from: Promise<Loaded<T>>; outcome: Outcome }>();
	let lastReady = $state.raw<{ data: T }>();
	let mounted = true;

	$effect(() => {
		if (data.state !== 'loading') return;
		const from = data.later;
		let current = true;
		from.then(
			(outcome) => {
				if (current) arrived = { from, outcome };
			},
			(failure: Partial<App.Error> | undefined) => {
				if (current) arrived = { from, outcome: { state: 'failed', message: failure?.message ?? NOT_LOADED } };
			}
		);
		return () => {
			current = false;
		};
	});

	$effect(() => () => {
		mounted = false;
	});

	const shown = $derived(data.state !== 'loading' ? data : arrived?.from === data.later ? arrived.outcome : null);
	const content = $derived(shown?.state === 'ready' ? { data: shown.data } : shown === null || shown.state === 'waking' ? lastReady : undefined);

	$effect(() => {
		if (shown?.state === 'ready') lastReady = { data: shown.data };
	});

	function inFlight(): Promise<unknown> | undefined {
		if (data.state !== 'loading') return undefined;
		const limit = new Promise((resolve) => setTimeout(resolve, IN_FLIGHT_LIMIT_MS));
		return Promise.race([data.later.catch(() => undefined), limit]);
	}

	/** Waits for the read in flight first, so that reads do not pile up while the database resumes. */
	async function reload() {
		await inFlight();
		if (!mounted || shown?.state === 'ready' || shown?.state === 'failed') return;
		await refreshAll();
		await inFlight();
	}
</script>

{#if shown?.state === 'failed'}
	<p class="notice bad" role="alert">{shown.message}</p>
{:else if shown?.state !== 'ready'}
	<Waking {reload} />
{/if}
{#if content}
	{@render children(content.data)}
{/if}
