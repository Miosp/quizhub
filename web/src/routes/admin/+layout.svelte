<script lang="ts">
	import SubNav from '#lib/components/SubNav.svelte';

	let { data, children } = $props();
</script>

<SubNav label="Admin" links={data.sections} />
{@render children()}
