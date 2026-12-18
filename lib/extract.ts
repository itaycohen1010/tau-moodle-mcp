// Turns downloaded Moodle files into text (or an image) the agent can read.

export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  let s = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|h[1-6]|tr|li|ul|ol|table|blockquote|pre)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "\t")
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, " [image: $1] ")
    // Keep link targets, so files linked from labels, pages and messages stay reachable.
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, "").trim();
      const target = href.trim();
      if (!/^(https?:|mailto:)/i.test(target)) return label;
      return label && label !== target ? `${label} (${target})` : target;
    })
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .replace(/[ \t ]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[  ]{2,}/g, " ")
    .trim();
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…" };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return named[code.toLowerCase()] ?? m;
  });
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export type Extracted =
  | { kind: "text"; text: string; note?: string }
  | { kind: "image"; base64: string; mimeType: string }
  | { kind: "unsupported"; note: string };

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "py", "c", "h", "cpp", "hpp", "java", "m", "r", "jl", "js", "ts", "sql", "sh",
  "tex", "bib", "csv", "tsv", "json", "xml", "yaml", "yml", "log", "dat",
]);
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const MAX_IMAGE_BYTES = 3_000_000;

export async function extract(bytes: Uint8Array, filename: string, contentType: string): Promise<Extracted> {
  const ext = filename.toLowerCase().split(".").pop() ?? "";

  if (ext === "pdf" || contentType === "application/pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = (text as string[]).map((t, i) => `--- page ${i + 1} of ${totalPages} ---\n${t.trim()}`);
    const joined = pages.join("\n\n");
    const note = joined.replace(/--- page.*---/g, "").trim().length < 40 * totalPages
      ? "This PDF has very little text; it may be scanned or handwritten."
      : undefined;
    return { kind: "text", text: joined, note };
  }

  if (ext === "docx") {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    return { kind: "text", text: value.trim() };
  }

  if (ext === "pptx") {
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(bytes);
    const slideNames = Object.keys(zip.files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
    const parts: string[] = [];
    for (const [i, name] of slideNames.entries()) {
      const xml = await zip.files[name].async("string");
      const paras = xml.split(/<\/a:p>/).map((p) => [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => m[1]).join("")).filter(Boolean);
      parts.push(`--- slide ${i + 1} ---\n${decodeEntities(paras.join("\n"))}`);
    }
    return { kind: "text", text: parts.join("\n\n") };
  }

  if (ext === "ipynb") {
    const nb = JSON.parse(new TextDecoder().decode(bytes)) as { cells?: { cell_type: string; source: string | string[]; outputs?: { text?: string | string[] }[] }[] };
    const src = (s: string | string[] | undefined) => (Array.isArray(s) ? s.join("") : s ?? "");
    const cells = (nb.cells ?? []).map((c) => {
      if (c.cell_type === "code") {
        const out = (c.outputs ?? []).map((o) => src(o.text)).filter(Boolean).join("");
        return "```python\n" + src(c.source) + "\n```" + (out ? `\nOutput:\n${truncate(out, 2000)}` : "");
      }
      return src(c.source);
    });
    return { kind: "text", text: cells.join("\n\n") };
  }

  if (ext === "html" || ext === "htm" || contentType === "text/html") {
    return { kind: "text", text: htmlToText(new TextDecoder().decode(bytes)) };
  }

  if (TEXT_EXTENSIONS.has(ext) || contentType.startsWith("text/")) {
    return { kind: "text", text: new TextDecoder().decode(bytes) };
  }

  const imageType = IMAGE_TYPES[ext] ?? (contentType.startsWith("image/") && contentType !== "image/svg+xml" ? contentType : undefined);
  if (imageType) {
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      return { kind: "unsupported", note: `This image is ${(bytes.byteLength / 1e6).toFixed(1)} MB, too large to send back.` };
    }
    return { kind: "image", base64: Buffer.from(bytes).toString("base64"), mimeType: imageType };
  }

  return {
    kind: "unsupported",
    note: `This file type (${ext || contentType}) can't be read as text yet. Size: ${(bytes.byteLength / 1e6).toFixed(2)} MB.`,
  };
}

/** Returns one window of a long text, with a line saying how to read on. */
export function page(text: string, offset: number, maxChars: number): string {
  const start = Math.max(0, Math.min(offset, text.length));
  const end = Math.min(text.length, start + maxChars);
  let out = text.slice(start, end);
  if (end < text.length) {
    out += `\n\n[Showing characters ${start}-${end} of ${text.length}. Call read_file again with offset=${end} to continue.]`;
  } else if (start > 0) {
    out += `\n\n[End of file. Showed characters ${start}-${end} of ${text.length}.]`;
  }
  return out;
}
