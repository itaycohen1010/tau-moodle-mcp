// Short-lived download links for course files.
// A link carries the file's address and an expiry, signed with a key derived from MCP_SECRET.
// It never carries the Moodle token: the server adds the token itself when it fetches the file.
import { createHmac, timingSafeEqual } from "node:crypto";
import { configuredSecret, MIN_SECRET_LENGTH } from "./status";

export const LINK_TTL_SECONDS = 60 * 60;

function key(): Buffer {
  const secret = configuredSecret();
  if (secret.length < MIN_SECRET_LENGTH) throw new Error("MCP_SECRET is missing or too short, so download links can't be signed.");
  return createHmac("sha256", secret).update("tau-moodle-mcp download link v1").digest();
}

function sign(payload: string): string {
  return createHmac("sha256", key()).update(payload).digest("base64url");
}

export function makeDownloadLink(origin: string, fileUrl: string, filename: string, now = Date.now()): { url: string; expires: Date } {
  const expires = Math.floor(now / 1000) + LINK_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ u: fileUrl, e: expires })).toString("base64url");
  const safeName = filename.replace(/[\/\\]/g, "_") || "file";
  const url = `${origin.replace(/\/+$/, "")}/download/${encodeURIComponent(safeName)}?p=${payload}&s=${sign(payload)}`;
  return { url, expires: new Date(expires * 1000) };
}

export type LinkCheck = { ok: true; fileUrl: string } | { ok: false; reason: "bad" | "expired" };

export function checkDownloadLink(payload: string | null, signature: string | null, now = Date.now()): LinkCheck {
  if (!payload || !signature) return { ok: false, reason: "bad" };
  let expected: Buffer;
  try {
    expected = Buffer.from(sign(payload), "base64url");
  } catch {
    return { ok: false, reason: "bad" };
  }
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad" };
  let data: { u?: unknown; e?: unknown };
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad" };
  }
  if (typeof data.u !== "string" || typeof data.e !== "number") return { ok: false, reason: "bad" };
  if (data.e * 1000 < now) return { ok: false, reason: "expired" };
  return { ok: true, fileUrl: data.u };
}

/** The address people reach this deployment at, taken from the request. */
export function publicOrigin(req: Request): string {
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host")?.split(",")[0].trim() || url.host;
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim() || url.protocol.replace(":", "");
  return `${proto}://${host}`;
}
