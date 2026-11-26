/** Synchronous preload → main request for `{ serverUrl, token }`. Never carried in argv. */
export const CONFIG_CHANNEL = "aftermath:config";

export interface RendererConfig {
  readonly serverUrl: string;
  readonly token: string;
}
