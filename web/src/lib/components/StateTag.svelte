<script lang="ts">
	const GOOD = new Set(['OK', 'healthy', 'available', 'SUCCEEDED', 'COMPLETE', 'COMPLETED', 'SUCCESSFUL', 'Successful']);
	const BAD = new Set(['ALARM', 'unhealthy', 'FAILED', 'TIMED_OUT', 'ABORTED', 'ROLLED_BACK', 'REVERTED', 'EXPIRED', 'Failed', 'Overridden']);

	let { state }: { state: string } = $props();
	const tone = $derived(GOOD.has(state) ? 'good' : BAD.has(state) ? 'bad' : 'busy');
</script>

<span class="tag {tone}">{state.replaceAll('_', ' ').toLowerCase()}</span>
