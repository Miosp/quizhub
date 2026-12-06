<script lang="ts">
	/** Horizontal share, drawn without inline styles because of the content security policy. */
	let { share, tone = 'ink' }: { share: number; tone?: 'ink' | 'good' } = $props();
	const width = $derived(Math.max(0, Math.min(1, share)) * 100);
</script>

<svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
	<rect class="track" width="100" height="10" />
	<rect class={tone} {width} height="10" />
</svg>

<style>
	svg {
		display: block;
		width: 100%;
		height: 0.8rem;
	}
	.track {
		fill: var(--water-deep);
	}
	.ink {
		fill: var(--ink);
	}
	.good {
		fill: var(--green);
	}
</style>
