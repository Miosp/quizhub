<script lang="ts">
	/** Signal flags Alfa to Delta mark the options, so they differ by letter, pattern and colour. */
	let { index }: { index: number } = $props();
	const letter = $derived('ABCD'[index] ?? '?');
</script>

<span class="flag">
	<svg viewBox="0 0 36 30" aria-hidden="true" focusable="false">
		{#if index === 0}
			<path class="white" d="M1 1h17v28H1z" /><path class="blue" d="M18 1h17l-7 14 7 14H18z" />
		{:else if index === 1}
			<path class="red" d="M1 1h34l-7 14 7 14H1z" />
		{:else if index === 2}
			<path class="blue" d="M1 1h34v28H1z" /><path class="white" d="M1 6.6h34v16.8H1z" /><path
				class="red"
				d="M1 12.2h34v5.6H1z"
			/>
		{:else}
			<path class="yellow" d="M1 1h34v28H1z" /><path class="blue" d="M1 8h34v14H1z" />
		{/if}
		<path
			class="outline"
			d={index < 2 ? 'M1 1h34l-7 14 7 14H1z' : 'M1 1h34v28H1z'}
		/>
	</svg>
	<span class="letter">{letter}</span>
</span>

<style>
	.flag {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		flex: none;
	}
	svg {
		width: 2.25rem;
		height: auto;
	}
	.white {
		fill: #fff;
	}
	.blue {
		fill: var(--flag-blue);
	}
	.red {
		fill: var(--flag-red);
	}
	.yellow {
		fill: var(--flag-yellow);
	}
	.outline {
		fill: none;
		stroke: var(--ink);
		stroke-width: 1.5;
	}
	.letter {
		font: 600 1.5rem/1 var(--display);
		min-width: 0.9rem;
	}
</style>
