// Opens an external (LTI) activity such as WebWork the way the Moodle app does:
// Moodle signs the launch for this student, the server posts it to the tool and reads the page that comes back.
// Nothing is submitted beyond the launch itself, and the Moodle token is never sent to the tool.
import { MoodleError, readLimited, type Moodle } from "./moodle";
import { assertPublic } from "./external";
import { htmlToText } from "./extract";

export interface LaunchData { endpoint: string; parameters: { name: string; value: string }[] }

const MAX_PAGE_BYTES = 2_000_000;

export async function openLtiActivity(
  moodle: Moodle,
  instanceId: number,
  opts: { allowPrivate?: boolean; fetchImpl?: typeof fetch; onlyTools?: RegExp } = {},
): Promise<{ text: string; finalUrl: string; endpointHost: string } | undefined> {
  const doFetch = opts.fetchImpl ?? fetch;
  const launch = await moodle.call<LaunchData>("mod_lti_get_tool_launch_data", { toolid: instanceId });
  let url: URL;
  try {
    url = new URL(launch.endpoint);
  } catch {
    throw new MoodleError("Moodle gave no usable address for this activity.");
  }
  // Leave other tools (Zoom, say) alone: only launch the kind asked for.
  if (opts.onlyTools && !opts.onlyTools.test(url.host + url.pathname)) return undefined;
  if (url.protocol !== "https:" && !(opts.allowPrivate && url.protocol === "http:")) throw new MoodleError("This activity's tool isn't on a secure (https) address, so it wasn't opened.");
  const toolHost = url.host;
  await assertPublic(url, opts.allowPrivate ?? false);

  const cookies = new Map<string, string>();
  const keepCookies = (res: Response) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  const steps: string[] = [];
  const params = Object.fromEntries(launch.parameters.map((p) => [p.name, p.value]));
  const version = [params.lti_version, params.lti_message_type].filter(Boolean).join(" ") || (params.login_hint ? "LTI 1.3 login" : "unknown");

  /** One request inside the tool's own site, carrying its session cookies. */
  const go = async (target: URL, method: "GET" | "POST", body?: string): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: "text/html,application/xhtml+xml",
      "user-agent": "Mozilla/5.0 (compatible; tau-moodle-mcp; Moodle app launch)",
    };
    if (body !== undefined) headers["content-type"] = "application/x-www-form-urlencoded";
    if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await doFetch(target, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    keepCookies(res);
    steps.push(`${method} ${target.pathname} -> ${res.status}`);
    return res;
  };

  /** Sends a request and follows redirects on the same site. 307 and 308 keep the form, as a browser does. */
  const follow = async (target: URL, method: "GET" | "POST", body?: string): Promise<Response> => {
    let res = await go(target, method, body);
    for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
      const loc = res.headers.get("location");
      if (!loc || hops >= 6) throw new MoodleError("The activity kept redirecting, so it was not followed.");
      const next = new URL(loc, url);
      if (next.host !== toolHost) {
        throw new MoodleError(`The activity sent the browser to another site (${next.hostname}), so it was not followed.${version.includes("1.3") ? " This activity uses the newer LTI 1.3 sign-in, which needs a browser signed in to Moodle." : ""}`);
      }
      url = next;
      const keepForm = (res.status === 307 || res.status === 308) && method === "POST";
      res = await go(url, keepForm ? "POST" : "GET", keepForm ? body : undefined);
      if (!keepForm) { method = "GET"; body = undefined; }
    }
    return res;
  };

  let res = await follow(url, "POST", new URLSearchParams(launch.parameters.map((p) => [p.name, p.value])).toString());
  let html = res.ok ? new TextDecoder().decode(await readLimited(res, MAX_PAGE_BYTES)) : "";

  // Some tools answer the launch with a page whose only job is to post a hidden form onward. Do what the browser would.
  for (let i = 0; i < 2 && res.ok; i++) {
    const form = autoForm(html, url, toolHost);
    if (!form) break;
    url = form.action;
    res = await follow(url, form.method, form.method === "POST" ? form.body : undefined);
    html = res.ok ? new TextDecoder().decode(await readLimited(res, MAX_PAGE_BYTES)) : "";
  }

  const trace = `Launch: ${version}; steps: ${steps.join(", ")}; cookies set: ${[...cookies.keys()].join(", ") || "none"}.`;
  if (!res.ok) throw new MoodleError(`The activity answered HTTP ${res.status}. ${trace}`);
  if (/<input[^>]+type=["']?password/i.test(html)) {
    throw new MoodleError(`The activity showed its own sign-in page, so it did not accept the launch from Moodle. ${trace}`);
  }
  return { text: htmlToText(html, url.toString()), finalUrl: url.toString(), endpointHost: toolHost };
}

/** A form made only of hidden fields that posts within the same site, the kind a page submits by itself. */
function autoForm(html: string, base: URL, host: string): { action: URL; method: "GET" | "POST"; body: string } | undefined {
  if (/<input[^>]+type=["']?password/i.test(html)) return undefined;
  const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
  if (forms.length !== 1) return undefined;
  const [, attrs, inner] = forms[0];
  const inputs = [...inner.matchAll(/<input\b([^>]*)>/gi)].map((m) => m[1]);
  const fields = inputs.filter((a) => /type=["']?hidden/i.test(a));
  const visible = inputs.filter((a) => !/type=["']?(hidden|submit)/i.test(a));
  if (fields.length === 0 || visible.length > 0) return undefined;
  const attr = (a: string, name: string) => a.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))?.slice(1).find((v) => v !== undefined);
  let action: URL;
  try {
    action = new URL(decodeHtml(attr(attrs, "action") ?? ""), base);
  } catch {
    return undefined;
  }
  if (action.host !== host) return undefined;
  const body = new URLSearchParams(fields.map((a) => [decodeHtml(attr(a, "name") ?? ""), decodeHtml(attr(a, "value") ?? "")] as [string, string]).filter(([n]) => n)).toString();
  return { action, method: /post/i.test(attr(attrs, "method") ?? "get") ? "POST" : "GET", body };
}

function decodeHtml(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

const DATE = /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i;
const WORDS = /\b(due|close[sd]?|open[sd]?|answers? (available|open)|deadline|ends?)\b|מועד|תאריך|נסגר|ייסגר|נפתח|הגשה|פתוח עד/i;

/** The lines of an activity page that talk about dates, such as "closes on 12/20/2026 at 11:59pm". */
export function dateLines(text: string, max = 8): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line || line.length > 300) continue;
    if (DATE.test(line) && (WORDS.test(line) || line.length < 80) && !out.includes(line)) out.push(line);
    if (out.length >= max) break;
  }
  return out;
}
