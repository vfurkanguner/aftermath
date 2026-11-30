/** Vite's `?raw` import: the file's text, inlined into the bundle. */
declare module "*.proto?raw" {
  const text: string;
  export default text;
}
