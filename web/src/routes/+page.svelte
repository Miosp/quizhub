<script lang="ts">
	import { enhance } from '$app/forms';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';

	let { form } = $props();
	const status = new FormStatus();
</script>

<div class="hero">
	<section class="stack">
		<h1>Join a game</h1>
		<p>Type the PIN from the big screen. You need no account.</p>
		<form method="POST" class="stack" use:enhance={status.submit({ reset: false })}>
			<div>
				<label for="pin">Game PIN</label>
				<input
					id="pin"
					name="pin"
					type="text"
					inputmode="numeric"
					autocomplete="off"
					pattern="\s*(\d\s*){'{6}'}"
					title="6 digits"
					required
				/>
			</div>
			<FormMessage {status} fallback={form?.message} />
			<button class="primary" disabled={status.pending}>{status.pending ? 'Looking for the game' : 'Continue'}</button>
		</form>
	</section>

	<section class="stack host">
		<h2>Run your own quiz</h2>
		<p>Write questions or start from a template in the marketplace, put the PIN on a screen and play.</p>
		<p class="row">
			<a class="button" href="/host">Host a game</a>
			<a href="/marketplace">Browse templates</a>
		</p>
	</section>
</div>

<style>
	.hero {
		display: grid;
		gap: 3rem;
		padding-top: clamp(0rem, 5vw, 3rem);
	}
	#pin {
		padding: 0.4rem 0.8rem;
		font: 600 3rem/1.1 var(--display);
		letter-spacing: 0.18em;
		font-variant-numeric: tabular-nums;
	}
	.host {
		padding-top: 1.5rem;
		border-top: 1px solid var(--ink);
	}
	@media (min-width: 50rem) {
		.hero {
			grid-template-columns: 3fr 2fr;
			gap: 5rem;
		}
		.host {
			padding: 0 0 0 2rem;
			border-top: 0;
			border-left: 1px solid var(--ink);
		}
	}
</style>
