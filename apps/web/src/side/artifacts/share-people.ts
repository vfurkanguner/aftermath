const EMAIL = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
const EMAIL_MAX = 254;

/** The addresses typed or pasted in one go (commas, semicolons, spaces or lines between them), and what is not one. */
export const readEmails = (text: string): { readonly emails: readonly string[]; readonly wrong: readonly string[] } => {
  const emails = new Set<string>();
  const wrong: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    // As mail apps copy it: `Ada <ada@example.com>`.
    const bracketed = /^<(.+)>$/.exec(part);
    const one = (bracketed?.[1] ?? part).toLowerCase();
    if (one === "") continue;
    if (one.length <= EMAIL_MAX && EMAIL.test(one)) emails.add(one);
    else wrong.push(part);
  }
  // The names around bracketed addresses are not mistakes.
  return { emails: [...emails], wrong: /<[^\s<>]+@[^\s<>]+>/.test(text) ? wrong.filter((w) => w.includes("@")) : wrong };
};
