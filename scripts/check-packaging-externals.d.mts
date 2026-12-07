// Types for the parts of check-packaging-externals.mjs the server's unit tests import.
/** Whether a package (or one of its subpaths) is bundled by an `ssr.noExternal` list. */
export function matchesNoExternal(noExternal: ReadonlyArray<string | RegExp>, name: string): boolean;
/** The bare package names one source file loads at run time (type-only imports left out). */
export function runtimeImportsOf(path: string): Set<string>;
/** The bundling rule over its inputs: one problem line per offender, sorted. */
export function unbundledDependencies(input: {
  readonly dependencies: ReadonlyArray<string>;
  readonly devDependencies: ReadonlyArray<string>;
  readonly noExternal: ReadonlyArray<string | RegExp>;
  /** Package name → the source files that load it at run time. */
  readonly imports: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly externals?: ReadonlyArray<string>;
  readonly peers?: ReadonlyArray<string>;
}): string[];
/** The bundling rule against the repository on disk (packages/server). */
export function checkBundlingRule(repoRoot?: string): Promise<string[]>;
