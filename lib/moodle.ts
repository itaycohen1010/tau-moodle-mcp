// Small, read-only client for Moodle's REST web services.
// The token only ever goes to the Moodle site named in MOODLE_URL.

export class MoodleError extends Error {}

export interface MoodleConfig {
  /** Site root without a trailing slash, e.g. https://moodle.tau.ac.il/2026 */
  baseUrl: string;
  token: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): MoodleConfig {
  const rawUrl = env.MOODLE_URL?.trim();
  const token = env.MOODLE_TOKEN?.trim();
  if (!rawUrl || !token) {
    throw new MoodleError("The server is missing MOODLE_URL or MOODLE_TOKEN. Set both in Vercel's environment variables.");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new MoodleError("MOODLE_URL is not a valid address.");
  }
  const allowHttp = env.ALLOW_HTTP_FOR_TESTS === "1";
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new MoodleError("MOODLE_URL must start with https://");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { baseUrl: url.origin + path, token };
}

type Scalar = string | number | boolean;
type Param = Scalar | Param[] | { [key: string]: Param } | undefined | null;

/** Moodle REST wants arrays and objects flattened as key[0]=..., key[sub]=... */
function flatten(value: Param, prefix: string, out: URLSearchParams): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}[${k}]` : k, out);
  } else if (typeof value === "boolean") {
    out.append(prefix, value ? "1" : "0");
  } else {
    out.append(prefix, String(value));
  }
}

export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
}

export interface SiteInfo {
  userid: number;
  fullname: string;
  sitename: string;
  release?: string;
  functions?: { name: string }[];
}

export class Moodle {
  private siteInfoPromise?: Promise<SiteInfo>;

  constructor(readonly config: MoodleConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  async call<T = unknown>(wsfunction: string, params: Record<string, Param> = {}): Promise<T> {
    const body = new URLSearchParams();
    body.set("wstoken", this.config.token);
    body.set("wsfunction", wsfunction);
    body.set("moodlewsrestformat", "json");
    // Apply the site's text filters (e.g. one language instead of Hebrew+English glued together)
    // and give embedded file links in the web-service form that read_file accepts.
    body.set("moodlewssettingfilter", "true");
    body.set("moodlewssettingfileurl", "true");
    flatten(params, "", body);

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.config.baseUrl}/webservice/rest/server.php`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(25_000),
      });
    } catch (err) {
      throw new MoodleError(`Could not reach Moodle (${(err as Error).name}).`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new MoodleError("Moodle redirected the request. Check that MOODLE_URL is this year's Moodle address.");
    }
    if (!res.ok) throw new MoodleError(`Moodle answered HTTP ${res.status} for ${wsfunction}.`);

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new MoodleError(`Moodle did not return JSON for ${wsfunction}. Check MOODLE_URL.`);
    }
    if (data && typeof data === "object" && !Array.isArray(data) && "exception" in data) {
      const e = data as { errorcode?: string; message?: string };
      if (e.errorcode === "invalidtoken") {
        throw new MoodleError("Moodle rejected the token (invalidtoken). It may have been reset; put the new one in MOODLE_TOKEN.");
      }
      throw new MoodleError(`Moodle error in ${wsfunction}: ${e.errorcode ?? "unknown"}: ${e.message ?? ""}`.trim());
    }
    return data as T;
  }

  siteInfo(): Promise<SiteInfo> {
    this.siteInfoPromise ??= this.call<SiteInfo>("core_webservice_get_site_info").catch((err) => {
      this.siteInfoPromise = undefined;
      throw err;
    });
    return this.siteInfoPromise;
  }

  /**
   * Accepts only file links that live on this Moodle site's pluginfile endpoints,
   * so the token can never be sent to another host. Returns the web-service form of the link.
   */
  isMoodleHost(input: string): boolean {
    try {
      return new URL(input).origin === new URL(this.config.baseUrl).origin;
    } catch {
      return false;
    }
  }

  normalizeFileUrl(input: string): URL {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new MoodleError("That is not a valid file address.");
    }
    const base = new URL(this.config.baseUrl);
    if (url.origin !== base.origin) {
      throw new MoodleError("Only files from this Moodle site can be read.");
    }
    const basePath = base.pathname.replace(/\/+$/, "");
    const wsPrefix = `${basePath}/webservice/pluginfile.php/`;
    const plainPrefix = `${basePath}/pluginfile.php/`;
    if (url.pathname.startsWith(plainPrefix)) {
      url.pathname = wsPrefix + url.pathname.slice(plainPrefix.length);
    } else if (!url.pathname.startsWith(wsPrefix)) {
      throw new MoodleError("Only Moodle file links (pluginfile.php) can be read. For other links, open them directly.");
    }
    url.searchParams.delete("token");
    url.hash = "";
    return url;
  }

  async downloadFile(fileUrl: string, maxBytes: number): Promise<DownloadedFile> {
    const url = this.normalizeFileUrl(fileUrl);
    const requestUrl = new URL(url);
    requestUrl.searchParams.set("token", this.config.token);

    let res: Response;
    try {
      res = await this.fetchImpl(requestUrl, { redirect: "manual", signal: AbortSignal.timeout(40_000) });
    } catch (err) {
      throw new MoodleError(`Could not download the file (${(err as Error).name}).`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new MoodleError("Moodle redirected the file download, so it was not followed.");
    }
    if (!res.ok) throw new MoodleError(`Moodle answered HTTP ${res.status} for that file.`);

    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) {
      throw new MoodleError(`The file is ${(declared / 1e6).toFixed(1)} MB, above the ${(maxBytes / 1e6).toFixed(0)} MB limit.`);
    }
    const bytes = await readLimited(res, maxBytes);
    const contentType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim().toLowerCase();

    // Moodle reports file errors as a small JSON body.
    if (contentType === "application/json" && bytes.length < 4096) {
      const text = new TextDecoder().decode(bytes);
      if (/"(error|exception|errorcode)"/.test(text)) {
        let msg = text;
        try {
          const j = JSON.parse(text);
          msg = j.error ?? j.message ?? text;
        } catch {}
        throw new MoodleError(`Moodle refused the file: ${msg}`);
      }
    }
    const filename = decodeURIComponent(url.pathname.split("/").pop() ?? "file");
    return { bytes, contentType, filename };
  }
}

export async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new MoodleError(`The file is larger than the ${(maxBytes / 1e6).toFixed(0)} MB limit.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
