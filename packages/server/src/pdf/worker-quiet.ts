/*
 * Loaded before pdf.js: what it looks for at its start, for drawing pages, which this worker never
 * does. Without them it says so on the server's log each time.
 */
const scope = globalThis as unknown as Record<string, unknown>;
for (const name of ["DOMMatrix", "Path2D", "ImageData"]) scope[name] ??= class {};
console.warn = () => undefined;
console.log = () => undefined;
export {};
