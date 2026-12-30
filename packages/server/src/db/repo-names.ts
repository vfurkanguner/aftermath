import { basename, dirname, join } from "node:path";

/** What repositories shown together are called: their folder's name, with the folders above it where two would read the same. */
export const named = <R extends { readonly path: string }>(repos: ReadonlyArray<R>): ReadonlyArray<R & { readonly name: string }> => {
  const nameOf = (path: string, depth: number): string => {
    const above = dirname(path);
    return depth === 0 || above === path ? basename(path) : join(nameOf(above, depth - 1), basename(path));
  };
  return repos.map((r) => {
    const others = repos.filter((o) => o.path !== r.path);
    let depth = 0;
    while (depth < 8 && others.some((o) => nameOf(o.path, depth) === nameOf(r.path, depth))) depth += 1;
    return { ...r, name: nameOf(r.path, depth) };
  });
};
