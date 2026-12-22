<script lang="ts">
	import { autoRefresh, DATABASE_LIMIT_MS, Latest } from '#lib/auto-refresh.svelte.ts';
	import Deferred from '#lib/components/Deferred.svelte';
	import { count, formatTime } from '#lib/format.ts';
	import type { Submission } from '#lib/types.ts';

	const STATUS: Record<Submission['status'], { label: string; tone: string }> = {
		pending: { label: 'Being checked', tone: 'busy' },
		in_review: { label: 'Waiting for an admin', tone: 'busy' },
		published: { label: 'Published', tone: 'good' },
		rejected: { label: 'Rejected', tone: 'bad' }
	};

	/** The other statuses are final. */
	const OPEN_STATUSES = new Set<Submission['status']>(['pending', 'in_review']);
	const REFRESH_MS = 5000;

	let { data } = $props();
	const submissions = new Latest(() => data.submissions);
	const waiting = $derived(submissions.data?.some(({ status }) => OPEN_STATUSES.has(status)));
	autoRefresh(() => (waiting && !submissions.loading ? REFRESH_MS : null), DATABASE_LIMIT_MS);
</script>

<svelte:head><title>Publications - QuizHub</title></svelte:head>

<div class="stack wide">
	<h1>Publications</h1>
	<Deferred data={data.submissions}>
		{#snippet children(submissions)}
			<ul class="plain ledger">
				{#each submissions as submission (submission.id)}
					{@const status = STATUS[submission.status] ?? { label: submission.status, tone: '' }}
					<li class="stack">
						<div class="row">
							<h2>{submission.title}</h2>
							<span class="tag {status.tone}">{status.label}</span>
						</div>
						{#if submission.status === 'rejected'}<p>Reason: {submission.rejectReason ?? 'none given'}</p>{/if}
						<p class="muted small numeric">
							Submitted {formatTime(submission.submittedAt)}{#if submission.status === 'published'}, published {formatTime(
									submission.publishedAt
								)}, copied {count(submission.copyCount, 'time')}, played {count(submission.timesPlayed, 'time')}.
								<a href="/marketplace/{submission.id}">Open</a>{/if}
						</p>
					</li>
				{:else}
					<li>Nothing published yet. Use Publish next to one of your quizzes.</li>
				{/each}
			</ul>
		{/snippet}
	</Deferred>
</div>
