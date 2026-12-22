<script lang="ts">
	import { enhance } from '$app/forms';
	import { autoRefresh, ON_RETURN } from '#lib/auto-refresh.svelte.ts';
	import Deferred from '#lib/components/Deferred.svelte';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { count, formatTime } from '#lib/format.ts';
	import { MAX_TITLE_LENGTH } from '#lib/limits.ts';
	import type { QuizSummary } from '#lib/types.ts';

	let { data, form } = $props();
	// The plan can change in the meantime.
	autoRefresh(() => ON_RETURN);
	const creating = new FormStatus();
	const status = new FormStatus();

	let dialog: HTMLDialogElement | undefined = $state();
	let toDelete = $state.raw<QuizSummary | null>(null);

	function confirmDelete(quiz: QuizSummary) {
		toDelete = quiz;
		dialog?.showModal();
	}
</script>

<svelte:head><title>My quizzes - QuizHub</title></svelte:head>

<div class="stack wide">
	<div class="row between">
		<h1>My quizzes</h1>
		{#if data.lastGame}<a class="button" href="/host/games/{data.lastGame}">Back to your last game</a>{/if}
	</div>

	<Deferred data={data.overview}>
		{#snippet children([quizzes, { plan, limits }])}
			<p class="muted numeric">
				Plan {plan}: {quizzes.length} of {limits.max_quizzes} quizzes, up to {limits.max_players} players per game,
				{count(limits.publish_per_month, 'publication')} per month.
			</p>

			<FormMessage {status} fallback={form?.message} />
			<ul class="plain ledger">
				{#each quizzes as quiz (quiz.id)}
					<li class="quiz">
						<div>
							<h2><a href="/host/quizzes/{quiz.id}">{quiz.title}</a></h2>
							<p class="muted small numeric">
								{count(quiz.questionCount, 'question')}, changed {formatTime(quiz.updatedAt)}{#if quiz.sourceTemplateId}, from a
									<a href="/marketplace/{quiz.sourceTemplateId}">template</a>{/if}
							</p>
						</div>
						<div class="row">
							<form method="POST" action="?/play" use:enhance={status.submit()}>
								<input type="hidden" name="quizId" value={quiz.id} />
								<button class="primary" disabled={quiz.questionCount === 0 || status.pending} aria-label="Play {quiz.title}">Play</button>
							</form>
							{#if quiz.questionCount > 0}
								<a class="button" href="/host/quizzes/{quiz.id}/publish" aria-label="Publish {quiz.title}">Publish</a>
							{/if}
							<button type="button" class="danger" onclick={() => confirmDelete(quiz)} aria-label="Delete {quiz.title}">Delete</button>
						</div>
					</li>
				{:else}
					<li>No quizzes yet. Create one below, or <a href="/marketplace">copy a template</a>.</li>
				{/each}
			</ul>

			<form method="POST" action="?/create" class="stack new" use:enhance={creating.submit()}>
				<h2>New quiz</h2>
				<div>
					<label for="title">Title</label>
					<input id="title" name="title" type="text" maxlength={MAX_TITLE_LENGTH} autocomplete="off" required />
				</div>
				<FormMessage status={creating} />
				<div><button class="primary" disabled={creating.pending}>{creating.pending ? 'Creating' : 'Create quiz'}</button></div>
			</form>
		{/snippet}
	</Deferred>
</div>

<dialog bind:this={dialog} aria-labelledby="delete-title">
	<form
		method="POST"
		action="?/delete"
		class="stack"
		use:enhance={status.submit({ onSuccess: () => dialog?.close() })}
	>
		<h2 id="delete-title">Delete "{toDelete?.title}"?</h2>
		<p>Past games and published templates stay.</p>
		<input type="hidden" name="quizId" value={toDelete?.id} />
		<FormMessage {status} />
		<div class="row">
			<button class="danger" disabled={status.pending}>Delete</button>
			<button type="button" onclick={() => dialog?.close()}>Keep</button>
		</div>
	</form>
</dialog>

<style>
	.quiz {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem 1.5rem;
		justify-content: space-between;
		align-items: center;
	}
	.quiz > div:first-child {
		flex: 1 1 18rem;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.new {
		max-width: 32rem;
	}
	dialog {
		border: 1px solid var(--ink);
		background: var(--paper);
		color: var(--ink);
		padding: 1.5rem;
		max-width: min(28rem, calc(100vw - 2rem));
	}
	dialog::backdrop {
		background: rgb(16 38 59 / 55%);
	}
</style>
