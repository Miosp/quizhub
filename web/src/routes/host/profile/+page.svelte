<script lang="ts">
	import { enhance } from '$app/forms';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import Waking from '#lib/components/Waking.svelte';
	import { FormStatus } from '#lib/form-status.svelte.ts';
	import { formatTime } from '#lib/format.ts';
	import { MAX_DISPLAY_NAME_LENGTH } from '#lib/limits.ts';

	let { data, form } = $props();
	const status = new FormStatus();
	let edited = $state(false);
</script>

<svelte:head><title>Profile - QuizHub</title></svelte:head>

<div class="stack wide narrow">
	<h1>Profile</h1>
	{#if data.profile.state === 'waking'}
		<Waking />
	{:else}
		{@const profile = data.profile.data}
		<form method="POST" class="stack" use:enhance={status.submit({ reset: false, onSuccess: () => (edited = false) })}>
			<div>
				<label for="displayName">Display name</label>
				<input
					id="displayName"
					name="displayName"
					type="text"
					value={profile.displayName}
					maxlength={MAX_DISPLAY_NAME_LENGTH}
					autocomplete="name"
					oninput={() => (edited = true)}
					required
				/>
				<p class="muted small">Shown as the author of quizzes you publish from now on.</p>
			</div>
			<FormMessage {status} fallback={form && 'message' in form ? form.message : undefined} />
			<div class="row">
				<button class="primary" disabled={status.pending}>{status.pending ? 'Saving' : 'Save'}</button>
				<span role="status">{form && 'saved' in form && !edited ? 'Saved' : ''}</span>
			</div>
		</form>
		<dl class="facts">
			<dt>Email</dt><dd>{data.email}</dd>
			<dt>Plan</dt><dd>{profile.plan}</dd>
			<dt>Host ID</dt><dd>{profile.id}</dd>
			<dt>Host since</dt><dd>{formatTime(profile.createdAt)}</dd>
		</dl>
	{/if}
</div>

<style>
	.narrow {
		max-width: 34rem;
	}
</style>
