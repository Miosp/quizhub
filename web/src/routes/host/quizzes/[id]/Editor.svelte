<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { beforeNavigate } from '$app/navigation';
	import Flag from '#lib/components/Flag.svelte';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import {
		MAX_OPTIONS,
		MAX_OPTION_LENGTH,
		MAX_QUESTIONS,
		MAX_QUESTION_LENGTH,
		MAX_TITLE_LENGTH,
		MIN_OPTIONS
	} from '#lib/limits.ts';
	import type { Question, Quiz } from '#lib/types.ts';

	let { quiz }: { quiz: Quiz } = $props();

	let title = $state(untrack(() => quiz.title));
	let questions: Question[] = $state(untrack(() => structuredClone(quiz.questions)));
	const status = new FormStatus();

	const snapshot = () => JSON.stringify({ title, questions });
	let saved = $state(untrack(snapshot));
	let sent = '';
	let savedOnce = $state(false);
	const changed = $derived(snapshot() !== saved);

	let list: HTMLOListElement | undefined = $state();

	async function addQuestion() {
		questions.push({ text: '', imageKey: null, options: ['', ''], correctOption: 0 });
		await tick();
		list?.querySelector<HTMLTextAreaElement>('li:last-child textarea')?.focus();
	}

	function move(index: number, offset: number) {
		const [question] = questions.splice(index, 1);
		if (question) questions.splice(index + offset, 0, question);
	}

	function removeOption(question: Question, index: number) {
		question.options.splice(index, 1);
		if (question.correctOption > index) question.correctOption--;
		else if (question.correctOption === index) question.correctOption = 0;
	}

	const submit = status.submit({
		reset: false,
		onSuccess: () => {
			saved = sent;
			savedOnce = true;
		}
	});

	beforeNavigate((navigation) => {
		if (!changed || status.pending) return;
		if (navigation.type === 'leave') navigation.cancel();
		else if (navigation.type !== 'form' && !confirm('Leave without saving your changes?')) navigation.cancel();
	});
</script>

<form
	method="POST"
	class="stack wide"
	use:enhance={(input) => {
		sent = snapshot();
		return submit(input);
	}}
>
	<h1>Edit quiz</h1>
	<div>
		<label for="title">Title</label>
		<input id="title" name="title" type="text" bind:value={title} maxlength={MAX_TITLE_LENGTH} required />
	</div>
	<input type="hidden" name="questions" value={JSON.stringify(questions)} />

	<ol class="plain stack wide" bind:this={list}>
		{#each questions as question, number (question)}
			<li class="sheet stack">
				<div class="row between">
					<h2>Question {number + 1}</h2>
					<div class="row">
						<button type="button" onclick={() => move(number, -1)} disabled={number === 0} aria-label="Move question {number + 1} up">Up</button>
						<button
							type="button"
							onclick={() => move(number, 1)}
							disabled={number === questions.length - 1}
							aria-label="Move question {number + 1} down">Down</button
						>
						<button type="button" class="danger" onclick={() => questions.splice(number, 1)} aria-label="Remove question {number + 1}">Remove</button>
					</div>
				</div>
				<div>
					<label for="text-{number}">Text</label>
					<textarea id="text-{number}" bind:value={question.text} maxlength={MAX_QUESTION_LENGTH} required></textarea>
				</div>
				<fieldset class="stack">
					<legend class="label">Options; select the right one</legend>
					{#each question.options as _, index (index)}
						<div class="option">
							<input
								type="radio"
								name="correct-{number}"
								value={index}
								bind:group={question.correctOption}
								aria-label="Option {index + 1} is right"
							/>
							<Flag {index} />
							<input
								type="text"
								bind:value={question.options[index]}
								maxlength={MAX_OPTION_LENGTH}
								aria-label="Option {index + 1}"
								required
							/>
							{#if question.options.length > MIN_OPTIONS}
								<button type="button" onclick={() => removeOption(question, index)} aria-label="Remove option {index + 1}">Remove</button>
							{/if}
						</div>
					{/each}
					{#if question.options.length < MAX_OPTIONS}
						<div><button type="button" onclick={() => question.options.push('')}>Add option</button></div>
					{/if}
				</fieldset>
			</li>
		{:else}
			<li>No questions yet.</li>
		{/each}
	</ol>

	{#if questions.length < MAX_QUESTIONS}
		<div><button type="button" onclick={addQuestion}>Add question</button></div>
	{/if}

	<div class="savebar">
		<FormMessage {status} />
		<div class="row">
			<button class="primary" disabled={status.pending || !changed}>{status.pending ? 'Saving' : 'Save'}</button>
			<span role="status">{changed ? 'Unsaved changes' : savedOnce ? 'Saved' : ''}</span>
			<a href="/host">Back to my quizzes</a>
		</div>
	</div>
</form>

<style>
	fieldset {
		margin: 0;
		padding: 0;
		border: 0;
		min-width: 0;
	}
	.option {
		display: flex;
		gap: 0.75rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.option input[type='text'] {
		flex: 1 1 10rem;
	}
	.option input[type='radio'] {
		width: 1.4rem;
		height: 1.4rem;
		accent-color: var(--green);
	}
	.savebar {
		position: sticky;
		bottom: 0;
		padding: 0.75rem 0;
		background: var(--water);
		border-top: 1px solid var(--ink);
	}
</style>
