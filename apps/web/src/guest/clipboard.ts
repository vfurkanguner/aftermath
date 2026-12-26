/**
 * A guest link is plain `http://<address>`, where browsers offer no `navigator.clipboard`: the copy
 * buttons (messages, code, tables) then copy through a hidden field, the way that still works there.
 */
export const copyWithoutClipboard = (): void => {
  if ((navigator.clipboard as Clipboard | undefined) !== undefined) return;
  const writeText = (text: string): Promise<void> => {
    const back = document.activeElement;
    const field = document.createElement("textarea");
    field.value = text;
    field.className = "sr-only";
    document.body.append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    if (back instanceof HTMLElement) back.focus({ preventScroll: true });
    return copied ? Promise.resolve() : Promise.reject(new Error("copy"));
  };
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
};
