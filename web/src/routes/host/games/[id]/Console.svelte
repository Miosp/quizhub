<script lang="ts">
	import { untrack } from 'svelte';
	import Bar from '#lib/components/Bar.svelte';
	import ConnectionNotice from '#lib/components/ConnectionNotice.svelte';
	import Flag from '#lib/components/Flag.svelte';
	import Leaderboard from '#lib/components/Leaderboard.svelte';
	import QrCode from '#lib/components/QrCode.svelte';
	import ScaleTimer from '#lib/components/ScaleTimer.svelte';
	import { PendingStart } from '#lib/pending-start.svelte.ts';
	import { GamePoller } from '#lib/poller.svelte.ts';
	import type { HostState } from '#lib/types.ts';
	import { keepScreenAwake } from '#lib/wake-lock.ts';

	const POLL_INTERVAL_MS = 1000;
	const COMMAND_TIMEOUT_MS = 15_000;
	const NO_CONNECTION = 'No connection. Check your network and try again.';

	let {
		gameId,
		initial,
		joinUrl,
		qr
	}: { gameId: string; initial: HostState; joinUrl: string; qr: { path: string; size: number } } = $props();

	const url = untrack(() => `/api/host/games/${gameId}`);
	const poller = new GamePoller(url, untrack(() => initial), () => POLL_INTERVAL_MS);
	$effect(() => poller.start());

	let busy = $state(false);
	let message = $state('');

	const host = $derived(poller.state);
	const game = $derived(host.game);
	const question = $derived(game.question);
	const playing = $derived(!poller.ended && game.phase !== 'finished' && game.phase !== 'aborted');
	const answerTotal = $derived(host.distribution?.reduce((sum, votes) => sum + votes, 0) ?? 0);
	const last = $derived(game.questionIndex + 1 >= game.questionCount);
	const joinHost = $derived(new URL(joinUrl).host);

	const pendingStart = new PendingStart();
	const starting = $derived(game.phase === 'lobby' && host.startRequested === true);
	$effect(() => {
		if (starting) return pendingStart.watch();
	});
	$effect(() => {
		if (playing) return keepScreenAwake();
	});

	async function command(body: object) {
		busy = true;
		message = '';
		try {
			const response = await fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS)
			});
			if (!response.ok) {
				const failure = (await response.json().catch(() => null)) as { message?: string } | null;
				message = failure?.message ?? 'That did not work. Try again.';
			}
		} catch {
			message = NO_CONNECTION;
		}
		busy = false;
		poller.refresh();
	}

	const skip = () => command({ action: 'skip', phase: game.phase, questionIndex: game.questionIndex });
</script>

<div class="stack">
	<ConnectionNotice reconnecting={poller.reconnecting} />
	{#if poller.ended === 'signed-out'}
		<p class="notice bad">You are signed out. <a href="/host/games/{gameId}" data-sveltekit-reload>Sign in again</a>; the game goes on.</p>
	{:else if poller.ended === 'gone'}
		<p class="notice bad">This game has expired. <a href="/host">Back to my quizzes</a></p>
	{/if}

	<div class="row between">
		<h1>{game.title}</h1>
		<p class="numeric players" aria-live="polite">{game.playerCount} of {game.maxPlayers} players</p>
	</div>

	<div role="alert">{#if message}<p class="notice bad">{message}</p>{/if}</div>

	{#if game.phase === 'lobby'}
		<div class="lobby">
			<section class="stack">
				<p>Join at <strong>{joinHost}</strong> with this PIN, or scan the code.</p>
				<p class="pin numeric"><span class="visually-hidden">Game PIN</span> {host.pin}</p>
				<div class="row">
					<button type="button" class:primary={!host.prepared} disabled={busy || host.prepared} onclick={() => command({ action: 'prepare' })}>
						{host.prepared ? 'Prepared' : 'Prepare'}
					</button>
					<button
						type="button"
						class:primary={host.prepared}
						disabled={busy || !host.prepared || (starting && !pendingStart.overdue)}
						onclick={() => command({ action: 'start' })}
					>
						{pendingStart.overdue ? 'Start again' : starting ? 'Starting' : 'Start'}
					</button>
				</div>
				<p class="muted small">
					{#if starting}
						The first question opens as soon as the servers are ready.
						{#if pendingStart.overdue}If nothing happens, you can safely start again.{/if}
					{:else if host.prepared}
						Servers are being added in the background. Start when everyone has joined.
					{:else}
						Prepare about two minutes before you start, so that enough servers are ready.
					{/if}
				</p>
			</section>
			<div class="sheet qr"><QrCode {...qr} label="QR code to join at {joinUrl}" /></div>
		</div>
	{:else if (game.phase === 'open' || game.phase === 'closed') && question}
		<div class="board" class:ranked={game.phase === 'closed'}>
			<section class="stack">
				<div class="row between">
					<p class="muted numeric">Question {game.questionIndex + 1} of {game.questionCount}, PIN {host.pin}</p>
					<p class="numeric">{host.answerCount} of {game.playerCount} answered</p>
				</div>
				<h2 class="question">{question.text}</h2>
				<ScaleTimer
					remainingMs={poller.remainingMs}
					totalMs={poller.phaseMs}
					label={game.phase === 'open' ? 'Time left to answer' : 'Time until the game goes on'}
				/>
				<ul class="plain options">
					{#each question.options as option, index (index)}
						{@const votes = host.distribution?.[index]}
						<li class:right={index === question.correctOption}>
							<Flag {index} />
							<div class="text">
								<span>{option}</span>
								{#if index === question.correctOption}<strong class="mark">Right answer</strong>{/if}
								{#if votes !== undefined}
									<Bar share={answerTotal === 0 ? 0 : votes / answerTotal} tone={index === question.correctOption ? 'good' : 'ink'} />
								{/if}
							</div>
							{#if votes !== undefined}<span class="votes numeric">{votes}<span class="visually-hidden"> answers</span></span>{/if}
						</li>
					{/each}
				</ul>
				<div>
					<button type="button" class="primary" disabled={busy} onclick={skip}>
						{game.phase === 'open' ? 'Skip to the answer' : last ? 'Skip to the result' : 'Skip to the next question'}
					</button>
				</div>
			</section>
			{#if game.phase === 'closed'}<Leaderboard rows={host.leaderboard} title="Leaderboard" />{/if}
		</div>
	{:else if game.phase === 'finished'}
		<Leaderboard rows={host.leaderboard} title="Final result" />
		<p class="row"><a class="button primary" href="/host">My quizzes</a><a href="/host/results">Past games</a></p>
	{:else if game.phase === 'aborted'}
		<p class="notice bad">The game was stopped, because nobody started it in time or because of a fault. Start a new one from your quizzes.</p>
		<p><a class="button primary" href="/host">My quizzes</a></p>
	{/if}
</div>

<style>
	.players {
		font: 600 1.6rem/1.1 var(--display);
	}
	.lobby {
		display: grid;
		gap: 2rem;
	}
	.pin {
		font: 600 clamp(4.5rem, 16vw, 9rem) / 0.95 var(--display);
		letter-spacing: 0.06em;
		color: var(--magenta-deep);
		max-width: none;
	}
	.board {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 2rem;
	}
	.qr {
		max-width: 22rem;
		background: #fff;
	}
	.question {
		font-size: clamp(1.9rem, 1.2rem + 3vw, 3.2rem);
		white-space: pre-line;
		overflow-wrap: anywhere;
	}
	.options {
		display: grid;
		gap: 0.75rem;
	}
	.options li {
		display: flex;
		align-items: center;
		gap: 1rem;
		padding: 0.75rem 1rem;
		border: 1.5px solid var(--ink);
		background: var(--paper);
		font-size: 1.25rem;
	}
	.options li.right {
		border-color: var(--green);
		box-shadow: inset 0 0 0 3px var(--green);
	}
	.text {
		flex: 1;
		min-width: 0;
		display: grid;
		gap: 0.35rem;
		overflow-wrap: anywhere;
	}
	.mark {
		font-size: 0.95rem;
		color: var(--green);
	}
	.votes {
		font: 600 2rem/1 var(--display);
	}
	@media (min-width: 50rem) {
		.lobby {
			grid-template-columns: 1fr 22rem;
		}
		.options {
			grid-template-columns: 1fr 1fr;
		}
	}
	@media (min-width: 60rem) {
		.board.ranked {
			grid-template-columns: minmax(0, 1fr) 20rem;
		}
		/* Everybody has read the question by now; the options, the ranking and the button have to fit on one screen. */
		.ranked .question {
			font-size: clamp(1.9rem, 0.6rem + 2vw, 3.2rem);
		}
	}
</style>
