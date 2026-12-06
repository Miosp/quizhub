<script lang="ts">
	let { path, size, label }: { path: string; size: number; label: string } = $props();
</script>

<svg viewBox="0 0 {size} {size}" role="img" aria-label={label} shape-rendering="crispEdges">
	<rect width={size} height={size} class="paper" />
	<path d={path} class="modules" />
</svg>

<style>
	svg {
		display: block;
		width: 100%;
		height: auto;
	}
	.paper {
		fill: #fff;
	}
	.modules {
		fill: #000;
	}
</style>
