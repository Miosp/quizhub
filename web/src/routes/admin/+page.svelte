<script lang="ts">
	import { enhance } from '$app/forms';
	import { autoRefresh, DATABASE_LIMIT_MS } from '#lib/auto-refresh.svelte.ts';
	import Deferred from '#lib/components/Deferred.svelte';
	import Flag from '#lib/components/Flag.svelte';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { count, formatTime } from '#lib/format.ts';
	import { MAX_REASON_LENGTH } from '#lib/limits.ts';

	const REFRESH_MS = 5000;

	let { data, form } = $props();
	autoRefresh(() => REFRESH_MS, DATABASE_LIMIT_MS);
	const review = new FormStatus();
	const plan = new FormStatus();
</script>

<svelte:head><title>Moderation - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Moderation</h1>
	<FormMessage status={review} fallback={form && 'message' in form ? form.message : undefined} />
	<p role="status">{form && 'done' in form ? form.done : ''}</p>

	<Deferred data={data.queue}>
		{#snippet children(queue)}
			<ul class="plain stack wide">
				{#each queue as submission (submission.id)}
					<li class="sheet stack">
						<h2>{submission.title}</h2>
						<p class="muted small">
							By {submission.authorName}, submitted {formatTime(submission.submittedAt)}, {count(submission.questions.length, 'question')}
						</p>
						<p>{submission.description}</p>
						<details>
							<summary>Questions and answers</summary>
							<ol class="plain ledger">
								{#each submission.questions as question, number (number)}
									<li class="stack">
										<h3>{number + 1}. {question.text}</h3>
										<ul class="plain stack">
											{#each question.options as option, index (index)}
												<li class="row"><Flag {index} /> {option}{#if index === question.correctOption}<span class="tag good">Right</span>{/if}</li>
											{/each}
										</ul>
									</li>
								{/each}
							</ol>
						</details>
						<div class="decision">
							<form method="POST" action="?/approve" use:enhance={review.submit()}>
								<input type="hidden" name="id" value={submission.id} />
								<button class="primary" disabled={review.pending} aria-label="Approve {submission.title}">Approve</button>
							</form>
							<form method="POST" action="?/reject" class="reject" use:enhance={review.submit()}>
								<input type="hidden" name="id" value={submission.id} />
								<input name="reason" type="text" aria-label="Reason for rejecting {submission.title}" placeholder="Reason" maxlength={MAX_REASON_LENGTH} required />
								<button class="danger" disabled={review.pending} aria-label="Reject {submission.title}">Reject</button>
							</form>
						</div>
					</li>
				{:else}
					<li>Nothing is waiting for review.</li>
				{/each}
			</ul>
		{/snippet}
	</Deferred>

	<form method="POST" action="?/plan" class="stack plan" use:enhance={plan.submit({ reset: false })}>
		<h2>Change a host's plan</h2>
		<div>
			<label for="hostId">Host ID, from the host's profile page</label>
			<input id="hostId" name="hostId" type="text" autocomplete="off" required />
		</div>
		<div>
			<label for="plan">Plan</label>
			<input id="plan" name="plan" type="text" autocomplete="off" list="plans" required />
			<datalist id="plans"><option value="free"></option><option value="pro"></option></datalist>
		</div>
		<FormMessage status={plan} />
		<div class="row">
			<button disabled={plan.pending}>Change plan</button>
			<span role="status">{form && 'planSet' in form ? form.planSet : ''}</span>
		</div>
	</form>
</div>

<style>
	.decision {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem 2rem;
	}
	.reject {
		display: flex;
		gap: 0.5rem;
		flex: 1 1 18rem;
	}
	.plan {
		max-width: 32rem;
	}
</style>
