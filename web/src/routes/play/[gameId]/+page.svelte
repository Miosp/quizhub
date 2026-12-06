<script lang="ts">
	import Game from './Game.svelte';
	import Waking from '#lib/components/Waking.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Playing - QuizHub</title></svelte:head>

{#if data.player.state === 'waking'}
	<Waking />
{:else}
	{#key data.gameId}
		<Game gameId={data.gameId} initial={data.player.data} server={data.server} />
	{/key}
{/if}
