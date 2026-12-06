<script lang="ts">
	import PanelView from '#lib/components/PanelView.svelte';
	import { formatTime } from '#lib/format.ts';

	let { data } = $props();
</script>

<svelte:head><title>Activity - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Activity</h1>
	<form method="GET" class="row">
		<label for="day">Day (UTC)</label>
		<select id="day" name="day" value={data.day}>
			{#each data.days as day (day)}<option value={day}>{day}</option>{/each}
		</select>
		<button>Show</button>
	</form>
	<PanelView title={data.day} panel={data.events}>
		{#snippet children(events)}
			<ul class="plain ledger">
				{#each events as event (event.id)}
					<li>
						<details>
							<summary><span class="numeric">{formatTime(event.time)}</span> {event.type} <span class="muted small">{event.source}</span></summary>
							<pre>{event.detail}</pre>
						</details>
					</li>
				{:else}<li>No events on this day.</li>{/each}
			</ul>
		{/snippet}
	</PanelView>
</div>

<style>
	select {
		width: auto;
	}
	label {
		margin: 0;
	}
</style>
