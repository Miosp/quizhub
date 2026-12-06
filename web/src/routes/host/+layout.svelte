<script lang="ts">
	import { page } from '$app/state';
	import SubNav from '#lib/components/SubNav.svelte';

	let { children } = $props();
	const running = $derived(page.route.id === '/host/games/[id]');
	const links = [
		{ href: '/host', label: 'Quizzes' },
		{ href: '/host/submissions', label: 'Publications' },
		{ href: '/host/results', label: 'Past games' },
		{ href: '/host/profile', label: 'Profile' }
	];
</script>

{#if !running}<SubNav label="Host" {links} />{/if}
{@render children()}
