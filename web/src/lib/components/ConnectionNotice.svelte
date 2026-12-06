<script lang="ts">
	let { reconnecting }: { reconnecting: boolean } = $props();
</script>

<div role="status" class="slot">
	{#if reconnecting}<p class="notice">Connection lost. Reconnecting; you stay in the game.</p>{/if}
</div>

<style>
	.slot {
		position: sticky;
		top: 0;
		z-index: 1;
	}
</style>
