/** An image bundled into main.js as a data URL. */
declare module "*.png?inline" {
  const dataUrl: string;
  export default dataUrl;
}
