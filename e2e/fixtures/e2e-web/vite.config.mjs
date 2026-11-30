// Vite's dependency cache inside the project: a card worktree's `node_modules` is a link to the
// fixture's own, outside the worktree, where a sandboxed suite may not write (ruling K-R13).
export default { cacheDir: ".vite-cache" };
