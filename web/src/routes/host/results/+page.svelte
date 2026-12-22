<script lang="ts">
	import { autoRefresh, Latest } from '#lib/auto-refresh.svelte.ts';
	import Bar from '#lib/components/Bar.svelte';
	import Deferred from '#lib/components/Deferred.svelte';
	import { count, formatPercent, formatTime } from '#lib/format.ts';

	const REFRESH_MS = 5000;
	/** A result is stored a few seconds after its game. Waiting for longer would only keep the database awake. */
	const REFRESH_LIMIT_MS = 60_000;

	let { data } = $props();
	const results = new Latest(() => data.results);
	const lastGameMissing = $derived(Boolean(data.lastGame) && results.data?.every(({ gameId }) => gameId !== data.lastGame));
	autoRefresh(() => (lastGameMissing && !results.loading ? REFRESH_MS : null), REFRESH_LIMIT_MS);
</script>

<svelte:head><title>Past games - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Past games</h1>
	{#if lastGameMissing}<p class="notice" role="status">Your last game has no result here. If it has just ended, the result appears within a minute.</p>{/if}
	<Deferred data={data.results}>
		{#snippet children(results)}
			<ul class="plain ledger">
				{#each results as result (result.gameId)}
					<li>
						<details>
							<summary>{result.title}, {formatTime(result.finishedAt)}, {count(result.playerCount, 'player')}</summary>
							<div class="scroll">
								<table>
									<thead><tr><th>Question</th><th>Answers</th><th colspan="2">Correct</th></tr></thead>
									<tbody>
										{#each result.questions as question, index (index)}
											{@const share = question.answers === 0 ? 0 : question.correct / question.answers}
											<tr>
												<td>{question.text}</td>
												<td class="numeric">{question.answers}</td>
												<td class="numeric">{question.answers === 0 ? '-' : formatPercent(share)}</td>
												<td class="bar"><Bar {share} tone="good" /></td>
											</tr>
										{/each}
									</tbody>
								</table>
							</div>
						</details>
					</li>
				{:else}
					<li>No finished games yet.{lastGameMissing ? '' : ' Results appear here shortly after a game ends.'}</li>
				{/each}
			</ul>
		{/snippet}
	</Deferred>
</div>

<style>
	.bar {
		width: 30%;
		min-width: 6rem;
		vertical-align: middle;
	}
</style>
