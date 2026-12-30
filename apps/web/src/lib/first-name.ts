/** "Ada Lin" → "Ada". */
export const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? "";
/** "Mina wants to close #483": what someone else asks for (`ThreadWaiting`), with their first name. */
export const waitingOf = (w: { readonly text: string }, by: string): string => `${firstName(by)} ${w.text.replace(/^W/, "w")}`;
