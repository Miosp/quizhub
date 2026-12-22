<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import { safeRefresh } from '#lib/auto-refresh.svelte.ts';
	import { readFlags, setFlag } from '#lib/flags.ts';
	import type { FormStatus } from '#lib/form-status.svelte.ts';

	let {
		profile,
		strategies,
		status
	}: {
		profile: {
			id: string;
			name: string;
			isFlags: boolean;
			latestVersion: number | null;
			deployedVersion: number | null;
			content: string;
			/** Suggested at first. */
			strategyId: string;
		};
		strategies: { id: string; name: string; minutes: number }[];
		status: FormStatus;
	} = $props();

	let content = $state(untrack(() => profile.content));
	let strategyId = $state(untrack(() => profile.strategyId));
	const flags = $derived(profile.isFlags ? readFlags(content) : []);
	const changed = $derived(content !== profile.content);
</script>

<form method="POST" action="?/deploy" class="sheet stack" use:enhance={status.submit({ reset: false, onFailure: () => void safeRefresh() })}>
	<h3>{profile.name} <span class="muted small">{profile.deployedVersion === null ? 'not deployed yet' : `deployed version ${profile.deployedVersion}`}</span></h3>
	{#if profile.deployedVersion !== null && profile.latestVersion !== profile.deployedVersion}
		<p class="muted small">Version {profile.latestVersion} exists but is not deployed. This form starts from the deployed version.</p>
	{/if}
	<input type="hidden" name="deployedVersion" value={profile.deployedVersion ?? ''} />
	<input type="hidden" name="profileId" value={profile.id} />
	<input type="hidden" name="baseVersion" value={profile.latestVersion ?? ''} />

	{#if flags.length > 0}
		<fieldset class="flags">
			<legend class="label">Flags</legend>
			{#each flags as flag (flag.name)}
				<label>
					<input type="checkbox" checked={flag.enabled} onchange={(event) => (content = setFlag(content, flag.name, event.currentTarget.checked))} />
					{flag.name}
				</label>
			{/each}
		</fieldset>
		<input type="hidden" name="content" value={content} />
		<details><summary>Document</summary><pre>{content}</pre></details>
	{:else}
		<div>
			<label for="content-{profile.id}">Content</label>
			<textarea id="content-{profile.id}" name="content" rows="10" spellcheck="false" class="code" bind:value={content}></textarea>
		</div>
	{/if}

	<div class="row">
		<label class="visually-hidden" for="strategy-{profile.id}">Deployment strategy</label>
		<select id="strategy-{profile.id}" name="strategyId" bind:value={strategyId} required>
			{#each strategies as strategy (strategy.id)}<option value={strategy.id}>{strategy.name} ({strategy.minutes} min)</option>{/each}
		</select>
		<button class="primary" disabled={(!changed && profile.deployedVersion !== null) || status.pending}>Deploy</button>
	</div>
</form>

<style>
	select {
		width: auto;
		max-width: 100%;
	}
	.flags {
		margin: 0;
		padding: 0;
		border: 0;
		display: grid;
		gap: 0.25rem;
	}
	.flags label {
		display: flex;
		gap: 0.6rem;
		align-items: center;
		min-height: 2.25rem;
		margin: 0;
		font-weight: 400;
	}
	input[type='checkbox'] {
		width: 1.3rem;
		height: 1.3rem;
		accent-color: var(--ink);
	}
	.code {
		font-family: ui-monospace, monospace;
		font-size: 0.9rem;
	}
</style>
