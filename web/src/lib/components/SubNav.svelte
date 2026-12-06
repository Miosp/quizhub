<script lang="ts">
	import { page } from '$app/state';

	let { label, links }: { label: string; links: { href: string; label: string }[] } = $props();
</script>

<nav aria-label={label}>
	{#each links as { href, label } (href)}
		<a {href} aria-current={page.url.pathname === href ? 'page' : undefined}>{label}</a>
	{/each}
</nav>

<style>
	nav {
		display: flex;
		gap: 0.25rem 1.5rem;
		flex-wrap: wrap;
		margin-bottom: 1.75rem;
		border-bottom: 1px solid var(--ink);
	}
	a {
		padding: 0.5rem 0;
		font: 600 1.15rem/1.2 var(--display);
		color: var(--ink-soft);
		text-decoration: none;
		border-bottom: 4px solid transparent;
		margin-bottom: -1px;
	}
	a:hover,
	a[aria-current] {
		color: var(--ink);
		border-color: var(--magenta);
	}
</style>
