<script lang="ts">
	import '@fontsource/atkinson-hyperlegible/latin-400.css';
	import '@fontsource/atkinson-hyperlegible/latin-700.css';
	import '@fontsource/atkinson-hyperlegible/latin-ext-400.css';
	import '@fontsource/atkinson-hyperlegible/latin-ext-700.css';
	import '@fontsource/barlow-condensed/latin-600.css';
	import '@fontsource/barlow-condensed/latin-ext-600.css';
	import '#lib/styles/app.css';
	import { page } from '$app/state';

	let { data, children } = $props();

	const onConsole = $derived(page.route.id === '/host/games/[id]');
	const inGame = $derived(onConsole || page.route.id === '/play/[gameId]');
	const returnTo = $derived(encodeURIComponent(page.url.pathname + page.url.search));
	const links = $derived([
		{ href: '/marketplace', label: 'Marketplace' },
		{ href: '/host', label: 'Host' },
		...(data.user?.isAdmin ? [{ href: '/admin', label: 'Admin' }] : [])
	]);
	const isCurrent = (href: string) => page.url.pathname === href || page.url.pathname.startsWith(`${href}/`);
</script>

<svelte:head><title>QuizHub</title></svelte:head>

<a class="skip-link" href="#content">Skip to content</a>

{#if data.maintenance}
	<p class="maintenance">Maintenance in progress. Games may be interrupted.</p>
{/if}

{#if !inGame}
	<header>
		<div class="bar">
			<a class="brand" href="/">QuizHub</a>
			<nav aria-label="Main">
				{#each links as { href, label } (href)}
					<a {href} aria-current={isCurrent(href) ? 'page' : undefined}>{label}</a>
				{/each}
			</nav>
			{#if data.user}
				<form method="POST" action="/auth/logout">
					<button type="submit" class="plain" title="Signed in as {data.user.email}">Sign out</button>
				</form>
			{:else}
				<a class="plain" href="/auth/login?returnTo={returnTo}" data-sveltekit-reload>Sign in</a>
				<a class="plain" href="/auth/signup?returnTo={returnTo}" data-sveltekit-reload>Create account</a>
			{/if}
		</div>
		<svg class="scale" viewBox="0 0 40 2" preserveAspectRatio="none" aria-hidden="true">
			{#each { length: 20 }, index (index)}<rect x={index * 2} width="1" height="2" />{/each}
		</svg>
	</header>
{/if}

<main id="content" tabindex="-1" class:wide={onConsole}>
	{@render children()}
</main>

<style>
	header {
		background: var(--paper);
	}
	.maintenance {
		max-width: none;
		padding: 0.5rem 1rem;
		border-bottom: 1px solid var(--ink);
		background: var(--flag-yellow);
		color: var(--ink);
		font-weight: 700;
		text-align: center;
	}
	.bar {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.25rem 1.5rem;
		max-width: var(--measure);
		margin: 0 auto;
		padding: 0.5rem 1rem;
	}
	.brand {
		font: 600 1.7rem/1 var(--display);
		color: var(--magenta-deep);
		text-decoration: none;
	}
	nav {
		display: flex;
		gap: 1.25rem;
		flex: 1;
	}
	nav a,
	.plain {
		padding: 0.6rem 0;
		min-height: 0;
		border: 0;
		background: none;
		font: 600 1.2rem/1.2 var(--display);
		color: var(--ink);
		text-decoration: none;
	}
	.plain:hover,
	nav a:hover,
	nav a[aria-current] {
		text-decoration: underline;
		text-decoration-color: var(--magenta);
		text-decoration-thickness: 3px;
		text-underline-offset: 0.3em;
	}
	.scale {
		display: block;
		width: 100%;
		height: 6px;
		fill: var(--ink);
		border-block: 1px solid var(--ink);
	}
	main:focus {
		outline: none;
	}
</style>
