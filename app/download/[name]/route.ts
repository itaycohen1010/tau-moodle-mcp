import { configFromEnv, Moodle, MoodleError } from "../../../lib/moodle";
import { downloadExternal } from "../../../lib/external";
import { checkDownloadLink } from "../../../lib/links";
import { page } from "../../../lib/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_FILE_BYTES = 25_000_000;

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const check = checkDownloadLink(url.searchParams.get("p"), url.searchParams.get("s"));
  if (!check.ok) {
    return check.reason === "expired"
      ? page("הקישור כבר לא בתוקף", [{ ok: false, text: "קישור הורדה עובד שעה אחת. אפשר לבקש מ-Claude קישור חדש." }], 410)
      : page("הקישור לא תקין", [{ ok: false, text: "הקישור נקטע או שונה. אפשר לבקש מ-Claude קישור חדש." }], 403);
  }
  try {
    const moodle = new Moodle(configFromEnv());
    const file = moodle.isMoodleHost(check.fileUrl)
      ? await moodle.downloadFile(check.fileUrl, MAX_FILE_BYTES)
      : await downloadExternal(check.fileUrl, MAX_FILE_BYTES, { allowPrivate: process.env.ALLOW_HTTP_FOR_TESTS === "1" });
    const name = file.filename || "file";
    const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return new Response(Buffer.from(file.bytes), {
      headers: {
        "content-type": file.contentType || "application/octet-stream",
        "content-length": String(file.bytes.byteLength),
        "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
        "referrer-policy": "no-referrer",
      },
    });
  } catch (err) {
    const text = err instanceof MoodleError ? err.message : "לא הצלחתי להביא את הקובץ.";
    return page("ההורדה נכשלה", [{ ok: false, text }], 502);
  }
}
