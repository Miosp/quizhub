<script lang="ts">
	import { autoRefresh, ON_RETURN } from '#lib/auto-refresh.svelte.ts';
	import PanelView from '#lib/components/PanelView.svelte';
	import StateTag from '#lib/components/StateTag.svelte';
	import { formatTime } from '#lib/format.ts';

	const BYTES_PER_MIB = 1024 * 1024;

	let { data } = $props();
	autoRefresh(() => ON_RETURN);

	const size = (bytes: number | null) => (bytes === null ? '-' : `${(bytes / BYTES_PER_MIB).toFixed(1)} MiB`);
</script>

<svelte:head><title>Backups - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Backups</h1>
	<PanelView title="Backup jobs" panel={data.jobs}>
		{#snippet children(jobs)}
			<div class="scroll">
				<table>
					<thead><tr><th>Resource</th><th>State</th><th>Created</th><th>Message</th></tr></thead>
					<tbody>
						{#each jobs as job, index (index)}
							<tr><td>{job.resource}</td><td><StateTag state={job.state} /></td><td>{formatTime(job.createdAt)}</td><td>{job.message}</td></tr>
						{:else}<tr><td colspan="4">No backup jobs.</td></tr>{/each}
					</tbody>
				</table>
			</div>
		{/snippet}
	</PanelView>
	<PanelView title="Restore tests" panel={data.restores}>
		{#snippet children(jobs)}
			<div class="scroll">
				<table>
					<thead><tr><th>Resource</th><th>Restore</th><th>Validation</th><th>Created</th><th>Message</th></tr></thead>
					<tbody>
						{#each jobs as job, index (index)}
							<tr><td>{job.resource}</td><td><StateTag state={job.state} /></td><td><StateTag state={job.validation} /></td><td>{formatTime(job.createdAt)}</td><td>{job.message}</td></tr>
						{:else}<tr><td colspan="5">No restore jobs.</td></tr>{/each}
					</tbody>
				</table>
			</div>
		{/snippet}
	</PanelView>
	<PanelView title="Recovery points" panel={data.points}>
		{#snippet children(points)}
			<div class="scroll">
				<table>
					<thead><tr><th>Resource</th><th>Status</th><th>Created</th><th>Size</th></tr></thead>
					<tbody>
						{#each points as point, index (index)}
							<tr><td>{point.resource}</td><td><StateTag state={point.status} /></td><td>{formatTime(point.createdAt)}</td><td class="numeric">{size(point.bytes)}</td></tr>
						{:else}<tr><td colspan="4">No recovery points.</td></tr>{/each}
					</tbody>
				</table>
			</div>
		{/snippet}
	</PanelView>
</div>
