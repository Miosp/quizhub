<script lang="ts">
	import Bar from '#lib/components/Bar.svelte';
	import Waking from '#lib/components/Waking.svelte';
	import { count, formatPercent, formatTime } from '#lib/format.ts';

	let { data } = $props();
</script>

<svelte:head><title>Past games - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Past games</h1>
	{#if data.results.state === 'waking'}
		<Waking />
	{:else}
		<ul class="plain ledger">
			{#each data.results.data as result (result.gameId)}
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
				<li>No finished games yet. Results appear here shortly after a game ends.</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.bar {
		width: 30%;
		min-width: 6rem;
		vertical-align: middle;
	}
</style>
