// Fetches files that a course links to on other websites (for example a lecturer's own site).
// The Moodle token is never sent here. Only public internet addresses are allowed.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { MoodleError, readLimited, type DownloadedFile } from "./moodle";

const MAX_REDIRECTS = 5;

/** Links that only work after signing in to a university or cloud account. */
const SIGN_IN_HOSTS = [/(^|\.)sharepoint\.com$/i, /(^|\.)onedrive\.live\.com$/i, /^1drv\.ms$/i, /(^|\.)panopto\.eu$/i, /(^|\.)panopto\.com$/i];

export function needsSignIn(host: string): boolean {
  return SIGN_IN_HOSTS.some((re) => re.test(host));
}

/** Turns share-page links from common file hosts into direct download links. */
export function directDownloadUrl(input: URL): URL {
  const url = new URL(input);
  if (url.hostname === "drive.google.com") {
    const id = url.pathname.match(/\/file\/d\/([^/]+)/)?.[1] ?? url.searchParams.get("id");
    if (id) return new URL(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`);
  }
  if (url.hostname === "docs.google.com") {
    const m = url.pathname.match(/^\/(document|presentation)\/d\/([^/]+)/);
    if (m) return new URL(`https://docs.google.com/${m[1]}/d/${m[2]}/export?format=pdf`);
  }
  if (/(^|\.)dropbox\.com$/.test(url.hostname) && url.searchParams.has("dl")) {
    url.searchParams.set("dl", "1");
  }
  return url;
}

function isPrivateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isPrivateV4(ip);
  const v6 = ip.toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateV4(mapped[1]);
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8") || v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb") || v6.startsWith("ff");
}

export async function assertPublic(url: URL, allowPrivate: boolean): Promise<void> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new MoodleError("Only web links (http or https) can be read.");
  if (url.username || url.password) throw new MoodleError("Links with a user name or password in them are not read.");
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0) throw new MoodleError(`Could not find the website ${url.hostname}.`);
  if (addresses.some(isPrivateAddress)) throw new MoodleError("That link points to a private network address, so it was not opened.");
}

function filenameFrom(url: URL, contentDisposition: string | null): string {
  const star = contentDisposition?.match(/filename\*=(?:UTF-8'')?([^;]+)/i)?.[1];
  const plain = contentDisposition?.match(/filename="?([^";]+)"?/i)?.[1];
  const fromHeader = star ?? plain;
  if (fromHeader) {
    try {
      return decodeURIComponent(fromHeader.trim());
    } catch {
      return fromHeader.trim();
    }
  }
  const last = url.pathname.split("/").filter(Boolean).pop();
  try {
    return last ? decodeURIComponent(last) : url.hostname;
  } catch {
    return last ?? url.hostname;
  }
}

export interface ExternalOptions {
  fetchImpl?: typeof fetch;
  /** Only for local tests against a fake server on this machine. */
  allowPrivate?: boolean;
}

export async function downloadExternal(input: string, maxBytes: number, opts: ExternalOptions = {}): Promise<DownloadedFile & { finalUrl: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let url: URL;
  try {
    url = directDownloadUrl(new URL(input));
  } catch {
    throw new MoodleError("That is not a valid link.");
  }
  if (needsSignIn(url.hostname)) {
    throw new MoodleError(`This link is on ${url.hostname}, which needs a university or personal sign-in, so the connector can't open it. Open it yourself in the browser.`);
  }

  for (let hop = 0; ; hop++) {
    await assertPublic(url, opts.allowPrivate ?? false);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        redirect: "manual",
        headers: { "user-agent": "tau-moodle-mcp (read-only course file reader)", accept: "application/pdf,*/*;q=0.8" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new MoodleError(`Could not download from ${url.hostname} (${(err as Error).name}).`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= MAX_REDIRECTS) throw new MoodleError("The link redirected too many times.");
      const next = new URL(res.headers.get("location")!, url);
      if (needsSignIn(next.hostname) || /(^|[./-])(login|signin|sso|oauth2?|auth)([./?-]|$)/i.test(next.hostname + next.pathname)) {
        throw new MoodleError(`${url.hostname} sent the request to a sign-in page, so the connector can't open this file. Open it yourself in the browser.`);
      }
      url = next;
      continue;
    }
    if (!res.ok) throw new MoodleError(`${url.hostname} answered HTTP ${res.status} for that link.`);

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) {
      throw new MoodleError(`The file is ${(declared / 1e6).toFixed(1)} MB, above the ${(maxBytes / 1e6).toFixed(0)} MB limit.`);
    }
    const bytes = await readLimited(res, maxBytes);
    const contentType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim().toLowerCase();
    return { bytes, contentType, filename: filenameFrom(url, res.headers.get("content-disposition")), finalUrl: url.toString() };
  }
}
