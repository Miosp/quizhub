<script lang="ts">
	import { enhance } from '$app/forms';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import Waking from '#lib/components/Waking.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { MAX_NICKNAME_LENGTH } from '#lib/limits.ts';

	let { data, form } = $props();
	const status = new FormStatus();
</script>

<svelte:head><title>Join {data.pin} - QuizHub</title></svelte:head>

<div class="stack narrow">
	{#if data.game.state === 'waking'}
		<h1>Game {data.pin}</h1>
		<Waking />
	{:else}
		<p class="muted numeric">Game {data.pin}</p>
		<h1>{data.game.data.title}</h1>
		{#if data.game.data.phase === 'finished' || data.game.data.phase === 'aborted'}
			<p class="notice">This game is over. <a href="/">Enter another PIN</a></p>
		{:else if data.game.data.phase !== 'lobby'}
			<p class="notice">The game has already started. Ask the host for the next PIN. <a href="/">Enter another PIN</a></p>
		{:else}
			<form method="POST" class="stack" use:enhance={status.submit({ reset: false })}>
				<div>
					<label for="nickname">Nickname</label>
					<input
						id="nickname"
						name="nickname"
						type="text"
						maxlength={MAX_NICKNAME_LENGTH}
						autocomplete="nickname"
						enterkeyhint="go"
						required
					/>
					<p class="muted small">Shown on the big screen. Up to {MAX_NICKNAME_LENGTH} characters.</p>
				</div>
				<FormMessage {status} fallback={form?.message} />
				<button class="primary" disabled={status.pending}>{status.pending ? 'Joining' : 'Join the game'}</button>
			</form>
		{/if}
	{/if}
</div>

<style>
	.narrow {
		max-width: 30rem;
	}
	#nickname {
		font-size: 1.4rem;
	}
</style>
