<script lang="ts">
	import type { LeaderboardRow } from '#lib/types.ts';

	let { rows, title }: { rows: LeaderboardRow[]; title: string } = $props();
</script>

<section class="stack" aria-label={title}>
	<h2>{title}</h2>
	<ol class="plain ledger">
		{#each rows as row, index (index)}
			<li>
				<span class="rank numeric">{index + 1}</span>
				<span class="name">{row.nickname}</span>
				<span class="score numeric">{row.score}</span>
			</li>
		{:else}
			<li>Nobody has joined.</li>
		{/each}
	</ol>
</section>

<style>
	li {
		display: flex;
		gap: 1rem;
		align-items: baseline;
		font: 600 1.6rem/1.1 var(--display);
	}
	.rank {
		color: var(--magenta-deep);
		min-width: 1.5rem;
	}
	.name {
		flex: 1;
		overflow-wrap: anywhere;
	}
</style>
