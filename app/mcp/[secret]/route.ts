import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { configFromEnv, Moodle, MoodleError } from "../../../lib/moodle";
import { buildServer } from "../../../lib/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ secret: string }> };

const MIN_SECRET_LENGTH = 24;

function secretMatches(provided: string): boolean {
  const expected = process.env.MCP_SECRET ?? "";
  if (expected.length < MIN_SECRET_LENGTH) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function notFound() {
  return new Response("Not found", { status: 404 });
}

function rpcError(status: number, message: string) {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const { secret } = await ctx.params;
  if (!secretMatches(decodeURIComponent(secret))) return notFound();

  let moodle: Moodle;
  try {
    moodle = new Moodle(configFromEnv());
  } catch (err) {
    return rpcError(500, err instanceof MoodleError ? err.message : "Server setup error.");
  }

  const server = buildServer(moodle);
  // Stateless: a fresh server and transport for every request.
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // The JSON response is fully built before handleRequest returns.
    void transport.close();
    void server.close();
  }
}

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const { secret } = await ctx.params;
  if (!secretMatches(decodeURIComponent(secret))) return notFound();
  return rpcError(405, "This server is stateless; use POST.");
}

export async function DELETE(_req: Request, ctx: Ctx): Promise<Response> {
  const { secret } = await ctx.params;
  if (!secretMatches(decodeURIComponent(secret))) return notFound();
  return rpcError(405, "This server is stateless; there is no session to end.");
}
