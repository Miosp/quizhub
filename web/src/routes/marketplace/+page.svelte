<script lang="ts">
	import Deferred from '#lib/components/Deferred.svelte';
	import { count, formatPercent } from '#lib/format.ts';

	let { data } = $props();
</script>

<svelte:head><title>Marketplace - QuizHub</title></svelte:head>

<div class="stack wide">
	<div class="stack">
		<h1>Marketplace</h1>
		<p>Reviewed quizzes by other hosts. Copy one to your quizzes and change it as you like.</p>
		<form method="GET" role="search" class="search">
			<label for="q" class="visually-hidden">Search by title</label>
			<input id="q" name="q" type="search" value={data.search} maxlength="100" placeholder="Search by title" />
			<button>Search</button>
		</form>
	</div>

	<Deferred data={data.templates}>
		{#snippet children(templates)}
			<ul class="plain ledger">
				{#each templates as template (template.id)}
					<li class="stack">
						<h2><a href="/marketplace/{template.id}">{template.title}</a></h2>
						<p>{template.description}</p>
						<p class="muted small numeric">
							{count(template.questionCount, 'question')}, by {template.authorName}, copied {count(template.copyCount, 'time')},
							played {count(template.timesPlayed, 'time')}{#if template.correctRate !== null}, {formatPercent(
									template.correctRate
								)} answered correctly{/if}{#if template.averageStars !== null}, rated {template.averageStars.toFixed(1)} of 5{/if}
						</p>
					</li>
				{:else}
					<li>
						{#if data.search}No template matches "{data.search}". <a href="/marketplace">Show all</a>{:else}No templates yet.{/if}
					</li>
				{/each}
			</ul>
		{/snippet}
	</Deferred>
</div>

<style>
	.search {
		display: flex;
		gap: 0.5rem;
		max-width: 32rem;
	}
	li.stack {
		gap: 0.35rem;
	}
</style>
