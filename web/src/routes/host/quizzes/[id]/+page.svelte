<script lang="ts">
	import Editor from './Editor.svelte';
	import Waking from '#lib/components/Waking.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Edit quiz - QuizHub</title></svelte:head>

{#if data.quiz.state === 'waking'}
	<Waking />
{:else}
	{#key data.quiz.data.id}<Editor quiz={data.quiz.data} />{/key}
{/if}
