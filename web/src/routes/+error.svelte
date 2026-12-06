<script lang="ts">
	import { page } from '$app/state';
</script>

<div class="stack">
	<p class="muted numeric">Error {page.status}</p>
	<h1>{page.error?.message ?? 'Something went wrong.'}</h1>
	{#if page.status === 401}
		<p><a href="/auth/login" data-sveltekit-reload>Sign in again</a></p>
	{/if}
	<p><a href="/">Back to the start</a></p>
</div>
