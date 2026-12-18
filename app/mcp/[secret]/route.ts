import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { configFromEnv, Moodle, MoodleError } from "../../../lib/moodle";
import { buildServer } from "../../../lib/server";
import { publicOrigin } from "../../../lib/links";
import { checkSecret, envLines, page, wantsHtml, type SecretCheck } from "../../../lib/status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ secret: string }> };

function sameString(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

async function secretCheck(ctx: Ctx): Promise<SecretCheck> {
  const { secret } = await ctx.params;
  let provided = secret;
  try {
    provided = decodeURIComponent(secret);
  } catch {}
  return checkSecret(provided, sameString);
}

const SECRET_PROBLEM: Record<Exclude<SecretCheck, "ok">, string> = {
  missing: "MCP_SECRET לא מוגדר ב-Vercel, או שהוגדר אחרי הפריסה ולא נעשה Redeploy.",
  too_short: "MCP_SECRET ב-Vercel קצר מ-24 תווים, ולכן השרת לא מקבל אותו.",
  mismatch: "המחרוזת שבכתובת לא זהה ל-MCP_SECRET ב-Vercel. צריך להעתיק אותה שוב בדיוק, בלי רווחים.",
};

function notFound(req: Request, check: Exclude<SecretCheck, "ok">): Response {
  if (wantsHtml(req)) {
    return page("הכתובת לא נכונה", [{ ok: false, text: SECRET_PROBLEM[check] }], 404);
  }
  return new Response("Not found", { status: 404 });
}

function rpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

/** Some clients send a narrower Accept header; the transport requires both types. */
function withMcpAccept(req: Request): Request {
  const accept = req.headers.get("accept") ?? "";
  if (accept.includes("application/json") && accept.includes("text/event-stream")) return req;
  const headers = new Headers(req.headers);
  headers.set("accept", "application/json, text/event-stream");
  return new Request(req, { headers });
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const check = await secretCheck(ctx);
  if (check !== "ok") return notFound(req, check);

  let moodle: Moodle;
  try {
    moodle = new Moodle(configFromEnv());
  } catch (err) {
    return rpcError(500, err instanceof MoodleError ? err.message : "Server setup error.");
  }

  const server = buildServer(moodle, { publicOrigin: publicOrigin(req) });
  // Stateless: a fresh server and transport for every request.
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(withMcpAccept(req));
  } finally {
    // The JSON response is fully built before handleRequest returns.
    void transport.close();
    void server.close();
  }
}

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const check = await secretCheck(ctx);
  if (check !== "ok") return notFound(req, check);
  if (!wantsHtml(req)) return rpcError(405, "This server is stateless; use POST.");

  // Opened in a browser with the right secret: check the Moodle connection too.
  const lines: { ok: boolean | null; text: string }[] = envLines();
  try {
    const moodle = new Moodle(configFromEnv());
    const info = await moodle.siteInfo();
    lines.push({ ok: true, text: `החיבור למודל עובד. מחובר בתור ${info.fullname} (${info.sitename}).` });
    return page("הקונקטור עובד", [...lines, { ok: null, text: "זו הכתובת להדביק ב-Claude, בדיוק כמו שהיא כאן בשורת הכתובת." }]);
  } catch (err) {
    lines.push({ ok: false, text: `החיבור למודל נכשל: ${err instanceof MoodleError ? err.message : "שגיאה לא צפויה."}` });
    return page("הכתובת נכונה, אבל החיבור למודל לא עובד", lines);
  }
}

export async function DELETE(req: Request, ctx: Ctx): Promise<Response> {
  const check = await secretCheck(ctx);
  if (check !== "ok") return notFound(req, check);
  return rpcError(405, "This server is stateless; there is no session to end.");
}
