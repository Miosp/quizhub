<script lang="ts">
	/** Which task answered the last request. */
	let { zone, task }: { zone: string; task: string } = $props();
</script>

<span class="chip" title="Server that answered the last request">{zone} / task {task}</span>

<style>
	.chip {
		font: 600 1rem/1.4 var(--display);
		letter-spacing: 0.02em;
		padding: 0.05rem 0.6rem;
		border: 1px solid var(--magenta);
		color: var(--magenta-deep);
		background: var(--paper);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
</style>
