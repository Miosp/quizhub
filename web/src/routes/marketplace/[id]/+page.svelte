<script lang="ts">
	import { enhance } from '$app/forms';
	import Deferred from '#lib/components/Deferred.svelte';
	import Flag from '#lib/components/Flag.svelte';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { count } from '#lib/format.ts';

	const STARS = [1, 2, 3, 4, 5];

	let { data, form } = $props();
	const copying = new FormStatus();
	const rating = new FormStatus();
</script>

<svelte:head><title>Template - QuizHub</title></svelte:head>

<div class="stack">
	<p><a href="/marketplace">Marketplace</a></p>
	<Deferred data={data.template}>
		{#snippet children(template)}
			<div class="stack wide">
				<div class="stack">
					<h1>{template.title}</h1>
					<p>{template.description}</p>
					<p class="muted small">{count(template.questions.length, 'question')}, by {template.authorName}</p>
					<form method="POST" action="?/copy" use:enhance={copying.submit()}>
						<button class="primary" disabled={copying.pending}>{copying.pending ? 'Copying' : 'Use template'}</button>
					</form>
					<FormMessage status={copying} fallback={form?.message} />
					{#if !data.user}<p class="muted small">You will be asked to sign in, then press the button again.</p>{/if}
				</div>

				{#if data.user}
					<form method="POST" action="?/rate" class="row" use:enhance={rating.submit({ reset: false })}>
						<fieldset class="stars">
							<legend class="label">Your rating</legend>
							{#each STARS as stars (stars)}
								<label><input type="radio" name="stars" value={stars} required /> {stars}</label>
							{/each}
						</fieldset>
						<button disabled={rating.pending}>Rate</button>
						<FormMessage status={rating} />
						<p role="status">{form?.rated ? `Rated ${form.rated} of 5.` : ''}</p>
					</form>
				{/if}

				<section class="stack">
					<h2>Questions</h2>
					<p class="muted small">The right answers are shown after you copy the quiz.</p>
					<ol class="plain ledger">
						{#each template.questions as question, number (number)}
							<li class="stack">
								<h3>{number + 1}. {question.text}</h3>
								<ul class="plain options">
									{#each question.options as option, index (index)}<li><Flag {index} /> {option}</li>{/each}
								</ul>
							</li>
						{/each}
					</ol>
				</section>
			</div>
		{/snippet}
	</Deferred>
</div>

<style>
	.stars {
		display: flex;
		gap: 1rem;
		margin: 0;
		padding: 0;
		border: 0;
	}
	.stars label {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		min-height: 2.75rem;
	}
	.options {
		display: grid;
		gap: 0.5rem;
	}
	.options li {
		display: flex;
		align-items: center;
		gap: 0.75rem;
	}
</style>
