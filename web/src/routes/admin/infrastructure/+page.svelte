<script lang="ts">
	import { autoRefresh, safeRefresh } from '#lib/auto-refresh.svelte.ts';
	import PanelView from '#lib/components/PanelView.svelte';
	import StateTag from '#lib/components/StateTag.svelte';
	import { formatTime } from '#lib/format.ts';

	const REFRESH_MS = 10_000;

	let { data } = $props();
	autoRefresh(() => REFRESH_MS);

	const zoneList = (zones: Record<string, number>) =>
		Object.entries(zones)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([zone, tasks]) => `${zone}: ${tasks}`)
			.join(', ');
</script>

<svelte:head><title>Infrastructure - QuizHub</title></svelte:head>

<div class="stack wide">
	<div class="row between"><h1>Infrastructure</h1><button type="button" onclick={() => safeRefresh()}>Refresh</button></div>

	{#if data.cluster}
		<PanelView title="Services" panel={data.cluster.services}>
			{#snippet children(services)}
				<div class="scroll">
					<table>
						<thead><tr><th>Service</th><th>Desired</th><th>Running</th><th>Pending</th><th>Running per zone</th></tr></thead>
						<tbody>
							{#each services as service (service.name)}
								<tr class="numeric"><td>{service.name}</td><td>{service.desired}</td><td>{service.running}</td><td>{service.pending}</td><td>{zoneList(service.zones) || '-'}</td></tr>
							{:else}<tr><td colspan="5">No services.</td></tr>{/each}
						</tbody>
					</table>
				</div>
			{/snippet}
		</PanelView>

		<PanelView title="Traffic per zone, last 15 minutes" panel={data.cluster.zones}>
			{#snippet children(zones)}
				<div class="scroll">
					<table>
						<thead><tr><th>Zone</th><th>Requests</th><th>p95, last minute</th></tr></thead>
						<tbody>
							{#each zones as zone (zone.zone)}
								<tr class="numeric"><td>{zone.zone}</td><td>{zone.requests}</td><td>{zone.p95Ms === null ? '-' : `${zone.p95Ms} ms`}</td></tr>
							{:else}<tr><td colspan="3">No traffic.</td></tr>{/each}
						</tbody>
					</table>
				</div>
			{/snippet}
		</PanelView>

		<PanelView title="Load balancer targets" panel={data.cluster.targets}>
			{#snippet children(targets)}
				<div class="scroll">
					<table>
						<thead><tr><th>Group</th><th>Target</th><th>Zone</th><th>State</th></tr></thead>
						<tbody>
							{#each targets as target (`${target.group} ${target.target}`)}
								<tr><td>{target.group}</td><td>{target.target}</td><td>{target.zone}</td><td><StateTag state={target.state} /></td></tr>
							{:else}<tr><td colspan="4">No targets.</td></tr>{/each}
						</tbody>
					</table>
				</div>
			{/snippet}
		</PanelView>
	{/if}

	{#if data.database}
		<PanelView title="Database" panel={data.database.instances}>
			{#snippet children(database)}
				<p>Cluster <StateTag state={database.status} /></p>
				<ul class="plain ledger">
					{#each database.instances as instance (instance.name)}
						<li class="row">
							<strong>{instance.isWriter ? 'Writer' : 'Reader'}</strong>
							<span>{instance.name} in {instance.zone}</span>
							<StateTag state={instance.status} />
						</li>
					{/each}
				</ul>
			{/snippet}
		</PanelView>
	{/if}

	{#if data.cluster}
		<PanelView title="Alarms" panel={data.cluster.alarms}>
			{#snippet children(alarms)}
				<ul class="plain ledger">
					{#each alarms as alarm (alarm.name)}
						<li class="row"><StateTag state={alarm.state} /><span>{alarm.name}</span><span class="muted small">since {formatTime(alarm.since)}</span></li>
					{:else}<li>No alarms.</li>{/each}
				</ul>
			{/snippet}
		</PanelView>

		<PanelView title="Scaling" panel={data.cluster.scaling}>
			{#snippet children(activities)}
				<ul class="plain ledger">
					{#each activities as activity, index (index)}
						<li><span class="numeric">{formatTime(activity.time)}</span> {activity.service}: {activity.description} <StateTag state={activity.status} /></li>
					{:else}<li>No scaling activity.</li>{/each}
				</ul>
			{/snippet}
		</PanelView>
	{/if}
</div>
