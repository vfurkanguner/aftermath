/*
 * A small PDF for tests: a page per list of lines (Helvetica, from the top), and on the first page a
 * form of a text, a checkbox and a choice when asked for.
 */

const escaped = (text: string): string => text.replace(/[\\()]/g, "\\$&");

export const samplePdf = (pages: ReadonlyArray<ReadonlyArray<string>>, form = false): Uint8Array => {
  const objects: string[] = [];
  const add = (body: string): number => objects.push(body);
  const ref = (n: number): string => `${n} 0 R`;
  const catalog = add("");
  const tree = add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  const fields: number[] = [];
  pages.forEach((lines, i) => {
    const content = `BT /F1 14 Tf 18 TL 72 760 Td ${lines.map((l) => `(${escaped(l)}) Tj T*`).join(" ")} ET`;
    const stream = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    const page = add("");
    if (form && i === 0) {
      const box = (name: string, y: number, rest: string): number =>
        add(`<< /Type /Annot /Subtype /Widget /T (${name}) /Rect [72 ${y} 272 ${y + 24}] /P ${ref(page)} /F 4 /DA (/F1 12 Tf 0 g) /MK << /BC [0.5 0.5 0.5] >> ${rest} >>`);
      const look = add("<< /Type /XObject /Subtype /Form /BBox [0 0 200 24] /Length 0 >>\nstream\n\nendstream");
      fields.push(box("tenant", 500, "/FT /Tx /MaxLen 40"), box("agree", 460, `/FT /Btn /V /Off /AS /Off /AP << /N << /Yes ${ref(look)} /Off ${ref(look)} >> >>`), box("term", 420, "/FT /Ch /Ff 131072 /Opt [(1 year) (2 years)] /V (1 year)"));
    }
    objects[page - 1] = `<< /Type /Page /Parent ${ref(tree)} /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${ref(font)} >> >> /Contents ${ref(stream)}${form && i === 0 ? ` /Annots [${fields.map(ref).join(" ")}]` : ""} >>`;
    kids.push(page);
  });
  objects[tree - 1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map(ref).join(" ")}] >>`;
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${ref(tree)}${form ? ` /AcroForm << /Fields [${fields.map(ref).join(" ")}] /DR << /Font << /F1 ${ref(font)} >> >> >>` : ""} >>`;
  let out = "%PDF-1.7\n";
  const at: number[] = [];
  objects.forEach((body, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root ${ref(catalog)} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
};
