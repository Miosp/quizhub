<script lang="ts">
	import { untrack } from 'svelte';
	import { AnswerSubmission } from '#lib/answer.svelte.ts';
	import ConnectionNotice from '#lib/components/ConnectionNotice.svelte';
	import Flag from '#lib/components/Flag.svelte';
	import ScaleTimer from '#lib/components/ScaleTimer.svelte';
	import ServerChip from '#lib/components/ServerChip.svelte';
	import { GamePoller } from '#lib/poller.svelte.ts';
	import type { PlayerState } from '#lib/types.ts';
	import { keepScreenAwake } from '#lib/wake-lock.ts';

	let {
		gameId,
		initial,
		server
	}: { gameId: string; initial: PlayerState; server: { zone: string; task: string } } = $props();

	const url = untrack(() => `/api/play/${gameId}`);
	const poller = new GamePoller(url, untrack(() => initial), (state: PlayerState) => state.pollIntervalMs);
	$effect(() => poller.start());

	let submission = $state.raw<AnswerSubmission | null>(null);

	const player = $derived(poller.state);
	const game = $derived(player.game);
	const question = $derived(game.question);
	const playing = $derived(!poller.ended && game.phase !== 'finished' && game.phase !== 'aborted');
	const current = $derived(submission?.questionIndex === game.questionIndex ? submission : null);
	const sending = $derived(current?.state === 'sending');
	const chosen = $derived(player.answeredOption ?? (current && current.state !== 'failed' ? current.option : null));
	const timeUp = $derived(poller.remainingMs === 0);
	const correct = $derived(question !== null && question.correctOption !== null && chosen === question.correctOption);

	const announcement = $derived.by(() => {
		if (game.phase === 'open') return `Question ${game.questionIndex + 1} of ${game.questionCount}. ${question?.text ?? ''}`;
		if (game.phase === 'closed') return chosen === null ? 'No answer given.' : correct ? 'Correct.' : 'Wrong.';
		if (game.phase === 'finished') return `The game is over. You have ${player.score} points.`;
		return '';
	});

	$effect(() => {
		if (playing) return keepScreenAwake();
	});

	async function answer(option: number) {
		const { questionIndex } = game;
		const isOpen = () => game.phase === 'open' && game.questionIndex === questionIndex && !timeUp;
		submission = new AnswerSubmission(`${url}/answers`, questionIndex, option, isOpen);
		await submission.send();
		poller.refresh();
	}
</script>

<div class="screen">
	<header>
		<span class="name">{player.nickname}</span>
		<span class="score numeric">{player.score}<span class="muted small"> pts</span></span>
		<ServerChip {...poller.server ?? server} />
	</header>

	<ConnectionNotice reconnecting={poller.reconnecting} />
	<p class="visually-hidden" role="status">{announcement}</p>

	{#if poller.ended}
		<section class="stack">
			<h1>You are not in this game</h1>
			<p>The game may have expired, or this browser did not join it.</p>
			<p><a class="button primary" href="/">Enter a PIN</a></p>
		</section>
	{:else if game.phase === 'lobby'}
		<section class="stack lobby">
			<h1>{game.title}</h1>
			<p>You are in. Keep this page open; the first question appears by itself.</p>
			<p class="numeric">{game.playerCount} joined so far</p>
		</section>
	{:else if game.phase === 'open' && question}
		<section class="stack">
			<p class="muted numeric">Question {game.questionIndex + 1} of {game.questionCount}</p>
			<h1 class="question">{question.text}</h1>
			<ScaleTimer remainingMs={poller.remainingMs} totalMs={poller.phaseMs} label="Time left to answer" />
			<ul class="plain options">
				{#each question.options as option, index (index)}
					<li>
						<button
							type="button"
							class="option"
							class:chosen={chosen === index}
							aria-pressed={chosen === index}
							disabled={chosen !== null || timeUp}
							onclick={() => answer(index)}
						>
							<Flag {index} /><span>{option}</span>
						</button>
					</li>
				{/each}
			</ul>
			<div role="status">
				{#if sending}
					<p>Sending your answer.</p>
				{:else if chosen !== null}
					<p>Answer received. Wait for the result.</p>
				{:else if timeUp}
					<p>Time is up.</p>
				{/if}
			</div>
			<div role="alert">
				{#if current?.state === 'failed' && player.answeredOption === null}<p class="notice bad">{current.message}</p>{/if}
			</div>
		</section>
	{:else if game.phase === 'closed' && question}
		<section class="stack">
			<h1 class:good={correct} class:bad={chosen !== null && !correct}>
				{chosen === null ? 'No answer' : correct ? 'Correct' : 'Wrong'}
			</h1>
			<p class="question-recap">{question.text}</p>
			<ul class="plain options">
				{#each question.options as option, index (index)}
					<li class="option revealed" class:right={index === question.correctOption}>
						<Flag {index} />
						<span>
							{option}
							{#if index === question.correctOption}<strong class="mark">Right answer</strong>{/if}
							{#if index === chosen && index !== question.correctOption}<strong class="mark wrong">Your answer</strong>{/if}
						</span>
					</li>
				{/each}
			</ul>
			<ScaleTimer remainingMs={poller.remainingMs} totalMs={poller.phaseMs} label="Time until the next question" />
		</section>
	{:else if game.phase === 'finished'}
		<section class="stack lobby">
			<h1>Game over</h1>
			<p class="total numeric">{player.score}<span class="unit"> points</span></p>
			<p>The final ranking is on the big screen.</p>
			<p><a class="button" href="/">Join another game</a></p>
		</section>
	{:else if game.phase === 'aborted'}
		<section class="stack lobby">
			<h1>The game was stopped</h1>
			<p>Your host can start a new one. You will need its PIN.</p>
			<p><a class="button" href="/">Enter a PIN</a></p>
		</section>
	{:else}
		<p>Loading the question.</p>
	{/if}
</div>

<style>
	.screen {
		max-width: 36rem;
		margin: 0 auto;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 1.25rem;
	}
	header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.4rem 1rem;
		padding-bottom: 0.6rem;
		border-bottom: 1px solid var(--ink);
	}
	.name {
		/* On narrow screens the server chip moves to a line of its own. */
		flex: 1 1 8rem;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 700;
	}
	.score {
		font: 600 1.5rem/1 var(--display);
	}
	.question {
		font-size: clamp(1.7rem, 1.2rem + 3vw, 2.4rem);
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	.question-recap {
		white-space: pre-line;
	}
	.options {
		display: grid;
		gap: 0.75rem;
	}
	.option {
		display: flex;
		align-items: center;
		justify-content: flex-start;
		gap: 0.9rem;
		width: 100%;
		min-height: 4rem;
		padding: 0.6rem 1rem;
		border: 1.5px solid var(--ink);
		border-radius: 2px;
		background: var(--paper);
		font: 400 1.15rem/1.3 var(--body);
		text-align: left;
		overflow-wrap: anywhere;
	}
	.option.chosen {
		border-color: var(--magenta);
		box-shadow: inset 0 0 0 3px var(--magenta);
		opacity: 1;
	}
	.revealed {
		opacity: 0.75;
	}
	.revealed.right {
		opacity: 1;
		border-color: var(--green);
		box-shadow: inset 0 0 0 3px var(--green);
	}
	.mark {
		display: block;
		font-size: 0.9rem;
		color: var(--green);
	}
	.mark.wrong {
		color: var(--red);
	}
	h1.good {
		color: var(--green);
	}
	h1.bad {
		color: var(--red);
	}
	.total {
		font: 600 5rem/1 var(--display);
		color: var(--magenta-deep);
	}
	.unit {
		font-size: 1.5rem;
	}
	.lobby {
		padding-top: 8vh;
	}
</style>
