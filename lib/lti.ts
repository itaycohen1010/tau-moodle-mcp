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
  opts: { allowPrivate?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{ text: string; finalUrl: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const launch = await moodle.call<LaunchData>("mod_lti_get_tool_launch_data", { toolid: instanceId });
  let url: URL;
  try {
    url = new URL(launch.endpoint);
  } catch {
    throw new MoodleError("Moodle gave no usable address for this activity.");
  }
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
  const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");

  let res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(launch.parameters.map((p) => [p.name, p.value])).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  keepCookies(res);
  for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
    const loc = res.headers.get("location");
    if (!loc || hops >= 5) throw new MoodleError("The activity kept redirecting, so it was not followed.");
    const next = new URL(loc, url);
    if (next.host !== toolHost) throw new MoodleError(`The activity sent the browser to another site (${next.hostname}), so it was not followed.`);
    url = next;
    res = await doFetch(url, { headers: cookies.size ? { cookie: cookieHeader() } : {}, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    keepCookies(res);
  }
  if (!res.ok) throw new MoodleError(`The activity answered HTTP ${res.status}.`);
  const html = new TextDecoder().decode(await readLimited(res, MAX_PAGE_BYTES));
  return { text: htmlToText(html, url.toString()), finalUrl: url.toString() };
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
