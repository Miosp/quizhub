<script lang="ts">
	import { enhance } from '$app/forms';
	import { autoRefresh, Latest, safeRefresh } from '#lib/auto-refresh.svelte.ts';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import PanelView from '#lib/components/PanelView.svelte';
	import StateTag from '#lib/components/StateTag.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { formatTime } from '#lib/format.ts';
	import ProfileForm from './ProfileForm.svelte';

	const STOPPABLE = new Set(['DEPLOYING', 'BAKING', 'VALIDATING']);
	const RUNNING_REFRESH_MS = 5000;
	const IDLE_REFRESH_MS = 15_000;

	let { data, form } = $props();
	const status = new FormStatus();
	const refresh = () => void safeRefresh();

	const deployments = new Latest(() => data.deployments);
	autoRefresh(() => {
		if (deployments.loading) return null;
		return deployments.data?.some(({ running }) => running) ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS;
	});
</script>

<svelte:head><title>Flags and plans - QuizHub</title></svelte:head>

<div class="stack wide">
	<div class="row between"><h1>Flags and plans</h1><button type="button" onclick={refresh}>Refresh</button></div>
	<FormMessage {status} fallback={form && 'message' in form ? form.message : undefined} />
	<p role="status">{form && 'done' in form ? form.done : ''}</p>

	<PanelView title="Deployments" panel={data.deployments}>
		{#snippet children(deployments)}
			<div class="scroll">
				<table>
					<thead><tr><th>No.</th><th>Profile</th><th>Version</th><th>State</th><th>Progress</th><th>Started</th><th>Ended</th><th></th></tr></thead>
					<tbody>
						{#each deployments as deployment (deployment.number)}
							<tr class="numeric">
								<td>{deployment.number}</td><td>{deployment.profile}</td><td>{deployment.version}</td>
								<td><StateTag state={deployment.state} /></td><td>{deployment.percent} %</td>
								<td>{formatTime(deployment.startedAt)}</td><td>{formatTime(deployment.completedAt)}</td>
								<td>
									{#if STOPPABLE.has(deployment.state)}
										<form method="POST" action="?/stop" use:enhance={status.submit({ onFailure: refresh })}>
											<input type="hidden" name="number" value={deployment.number} />
											<button class="danger" disabled={status.pending} aria-label="Stop deployment {deployment.number}">Stop</button>
										</form>
									{/if}
								</td>
							</tr>
						{:else}<tr><td colspan="8">No deployments.</td></tr>{/each}
					</tbody>
				</table>
			</div>
		{/snippet}
	</PanelView>

	<PanelView title="Profiles" panel={data.profiles}>
		{#snippet children(config)}
			{#each config.profiles as profile (`${profile.id} ${profile.deployedVersion} ${profile.endedDeployment}`)}
				<ProfileForm {profile} strategies={config.strategies} {status} />
			{:else}<p>No profiles.</p>{/each}
		{/snippet}
	</PanelView>
</div>
