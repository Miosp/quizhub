<script lang="ts">
	import Console from './Console.svelte';
	import Waking from '#lib/components/Waking.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Run game - QuizHub</title></svelte:head>

{#if data.host.state === 'waking'}
	<Waking />
{:else}
	{#key data.gameId}
		<Console gameId={data.gameId} initial={data.host.data} joinUrl={data.joinUrl} qr={data.qr} />
	{/key}
{/if}
