<script lang="ts">
	/** Countdown drawn as a chart's scale bar: one segment per second. */
	let { remainingMs, totalMs, label }: { remainingMs: number | null; totalMs: number; label: string } = $props();

	const MAX_SEGMENTS = 60;
	const WIDTH = 600;
	const seconds = $derived(remainingMs === null ? null : Math.ceil(remainingMs / 1000));
	const segments = $derived(Math.min(MAX_SEGMENTS, Math.max(1, Math.ceil(totalMs / 1000))));
	const filled = $derived(remainingMs === null ? 0 : Math.min(1, remainingMs / (segments * 1000)));
	const segmentWidth = $derived(WIDTH / segments);
</script>

<div class="timer" role="timer" aria-label={label}>
	<span class="seconds numeric">{seconds ?? '-'}<span class="unit"> s</span></span>
	<svg viewBox="0 0 {WIDTH} 16" preserveAspectRatio="none" aria-hidden="true">
		{#each { length: segments }, index (index)}
			<rect class={index % 2 === 0 ? 'dark' : 'light'} x={index * segmentWidth} y="0" width={segmentWidth} height="16" />
		{/each}
		<rect class="gone" x={filled * WIDTH} y="0" width={(1 - filled) * WIDTH} height="16" />
		<rect class="frame" x="0" y="0" width={WIDTH} height="16" />
	</svg>
</div>

<style>
	.timer {
		display: flex;
		align-items: center;
		gap: 0.9rem;
	}
	.seconds {
		min-width: 3.2rem;
		font: 600 2rem/1 var(--display);
	}
	.unit {
		font-size: 1.1rem;
		color: var(--ink-soft);
	}
	svg {
		flex: 1;
		width: 0;
		height: 0.9rem;
	}
	.dark {
		fill: var(--ink);
	}
	.light {
		fill: #fff;
	}
	.gone {
		fill: var(--water-deep);
	}
	.frame {
		fill: none;
		stroke: var(--ink);
		stroke-width: 2;
		vector-effect: non-scaling-stroke;
	}
</style>
