<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { safeRefresh } from '#lib/auto-refresh.svelte.ts';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import Waking from '#lib/components/Waking.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { MAX_DESCRIPTION_LENGTH } from '#lib/limits.ts';
	import { forgetSubmissionId, submissionIdFor } from '#lib/submission-id.ts';

	const SUBMISSION_CHANGED = 'submission_changed';

	let { data, form } = $props();
	const status = new FormStatus();
	const quizId = $derived(page.params.id ?? '');

	let description = $state('');

	const submit = status.submit({
		reset: false,
		onSuccess: () => forgetSubmissionId(quizId, sessionStorage),
		onFailure: (code) => {
			if (code !== SUBMISSION_CHANGED) return;
			forgetSubmissionId(quizId, sessionStorage);
			void safeRefresh();
		}
	});
</script>

<svelte:head><title>Publish - QuizHub</title></svelte:head>

{#if data.quiz.state === 'waking'}
	<Waking />
{:else}
	{@const version = data.quiz.data.updatedAt}
	<form
		method="POST"
		class="stack"
		use:enhance={(input) => {
			input.formData.set('submissionId', submissionIdFor(quizId, [version, description], sessionStorage));
			return submit(input);
		}}
	>
		<h1>Publish "{data.quiz.data.title}"</h1>
		<p>
			An admin reviews the quiz as it is saved now. Once approved, everyone can copy it from the marketplace, under your
			<a href="/host/profile">display name</a>.
		</p>
		<input type="hidden" name="submissionId" value={data.fallbackSubmissionId} />
		<div>
			<label for="description">Description</label>
			<textarea id="description" name="description" bind:value={description} maxlength={MAX_DESCRIPTION_LENGTH} required></textarea>
		</div>
		<FormMessage {status} fallback={form?.message} />
		<div class="row">
			<button class="primary" disabled={status.pending}>{status.pending ? 'Submitting' : 'Submit for review'}</button>
			<a href="/host">Cancel</a>
		</div>
	</form>
{/if}
