<script lang="ts">
	import { autoRefresh, safeRefresh } from '#lib/auto-refresh.svelte.ts';
	import PanelView from '#lib/components/PanelView.svelte';
	import StateTag from '#lib/components/StateTag.svelte';
	import { formatTime } from '#lib/format.ts';

	const REFRESH_MS = 5000;

	let { data } = $props();
	autoRefresh(() => REFRESH_MS);
</script>

<svelte:head><title>Workflows - QuizHub</title></svelte:head>

<div class="stack wide">
	<div class="row between"><h1>Workflows</h1><button type="button" onclick={() => safeRefresh()}>Refresh</button></div>
	{#each data.workflows as workflow (workflow.title)}
		<PanelView title={workflow.title} panel={workflow.executions}>
			{#snippet children(executions)}
				<div class="scroll">
					<table>
						<thead><tr><th>Execution</th><th>Status</th><th>Current state</th><th>Started</th><th>Ended</th></tr></thead>
						<tbody>
							{#each executions as execution (execution.name)}
								<tr>
									<td>{execution.name}</td><td><StateTag state={execution.status} /></td><td>{execution.state ?? '-'}</td>
									<td>{formatTime(execution.startedAt)}</td><td>{formatTime(execution.stoppedAt)}</td>
								</tr>
							{:else}<tr><td colspan="5">No executions.</td></tr>{/each}
						</tbody>
					</table>
				</div>
			{/snippet}
		</PanelView>
	{/each}
</div>
