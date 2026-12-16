// Plain Hebrew status pages for checking the setup in a browser.
// They never show the token, the secret or any Moodle data beyond the account name.

export const MIN_SECRET_LENGTH = 24;

export function configuredSecret(): string {
  return (process.env.MCP_SECRET ?? "").trim();
}

export type SecretCheck = "ok" | "missing" | "too_short" | "mismatch";

export function checkSecret(provided: string, compare: (a: string, b: string) => boolean): SecretCheck {
  const expected = configuredSecret();
  if (!expected) return "missing";
  if (expected.length < MIN_SECRET_LENGTH) return "too_short";
  return compare(provided.trim(), expected) ? "ok" : "mismatch";
}

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function page(title: string, lines: { ok: boolean | null; text: string }[], status = 200): Response {
  const items = lines
    .map((l) => `<li><span class="mark">${l.ok === null ? "•" : l.ok ? "✅" : "❌"}</span> ${escape(l.text)}</li>`)
    .join("\n");
  const html = `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.6}
ul{list-style:none;padding:0}li{margin:10px 0}.mark{display:inline-block;width:1.6em}</style></head>
<body><h1>${escape(title)}</h1><ul>${items}</ul></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export function envLines(): { ok: boolean; text: string }[] {
  const secret = configuredSecret();
  const url = (process.env.MOODLE_URL ?? "").trim();
  const token = (process.env.MOODLE_TOKEN ?? "").trim();
  return [
    {
      ok: secret.length >= MIN_SECRET_LENGTH,
      text: !secret
        ? "MCP_SECRET לא מוגדר ב-Vercel."
        : secret.length < MIN_SECRET_LENGTH
          ? `MCP_SECRET קצר מדי (${secret.length} תווים). צריך לפחות ${MIN_SECRET_LENGTH}.`
          : "MCP_SECRET מוגדר.",
    },
    { ok: url.startsWith("https://"), text: !url ? "MOODLE_URL לא מוגדר ב-Vercel." : url.startsWith("https://") ? `MOODLE_URL מוגדר: ${url}` : "MOODLE_URL צריך להתחיל ב-https://" },
    { ok: !!token, text: token ? "MOODLE_TOKEN מוגדר." : "MOODLE_TOKEN לא מוגדר ב-Vercel." },
  ];
}

export function wantsHtml(req: Request): boolean {
  const accept = req.headers.get("accept") ?? "";
  return accept.includes("text/html") && !accept.includes("text/event-stream");
}
