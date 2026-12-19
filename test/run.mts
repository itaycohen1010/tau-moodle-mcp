// Local check against a fake Moodle: `npm test`. Uses no real account or token.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";

const SECRET = "test-secret-0123456789abcdefghij";
const TOKEN = "fake-token-for-tests";
const JSZip = (await import("jszip")).default;
let zoomLaunched = false;

// A one-page PDF with the text "Lecture one: vector spaces".
const SAMPLE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
  "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
  "4 0 obj<</Length 52>>stream\nBT /F1 12 Tf 10 50 Td (Lecture one: vector spaces) Tj ET\nendstream endobj\n" +
  "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
  "latin1",
);
let sawFilterSetting = false;

const fake = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const send = (body: unknown, type = "application/json") => {
    res.setHeader("content-type", type);
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  if (url.pathname === "/2026/webservice/rest/server.php") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const p = new URLSearchParams(raw);
    if (p.get("moodlewssettingfilter") === "true") sawFilterSetting = true;
    if (p.get("wstoken") !== TOKEN) return send({ exception: "x", errorcode: "invalidtoken", message: "Invalid token" });
    const base = `http://localhost:${(fake.address() as AddressInfo).port}/2026`;
    switch (p.get("wsfunction")) {
      case "core_webservice_get_site_info":
        return send({ userid: 7, fullname: "Test Student", sitename: "TAU Moodle (fake)" });
      case "core_enrol_get_users_courses":
        assert.equal(p.get("userid"), "7");
        return send([
          { id: 101, shortname: "MECH", fullname: "מכניקה", startdate: 1790000000, enddate: 0 },
          { id: 99, shortname: "OLD", fullname: "Old course", enddate: 1600000000 },
          { id: 102, shortname: "CALC", fullname: "חדו\"א עם תאריך סיום ישן", enddate: 1600000000 },
        ]);
      case "core_course_get_contents":
        return send([
          { id: 1, name: "שבוע 1", section: 1, summary: "<p>Intro &amp; kinematics</p>", modules: [
            { id: 501, name: "הרצאה 1", modname: "resource", url: `${base}/mod/resource/view.php?id=501`, contents: [
              { type: "file", filename: "lecture1.py", filesize: 30, fileurl: `${base}/webservice/pluginfile.php/1/mod_resource/content/1/lecture1.py?forcedownload=1`, timemodified: 1790000000, mimetype: "text/x-python" },
            ] },
            { id: 502, name: "תרגיל 1", modname: "assign", url: `${base}/mod/assign/view.php?id=502` },
            { id: 503, instance: 40, name: "WebWork 1", modname: "lti", url: `${base}/mod/lti/view.php?id=503` },
            { id: 504, instance: 41, name: "ZOOM", modname: "lti", url: `${base}/mod/lti/view.php?id=504` },
            { id: 505, instance: 42, name: "WebWork 2", modname: "lti", url: `${base}/mod/lti/view.php?id=505` },
          ] },
        ]);
      case "mod_assign_get_assignments":
        assert.equal(p.get("courseids[0]"), "101");
        return send({ courses: [{ id: 101, fullname: "מכניקה", assignments: [{ id: 9, cmid: 502, course: 101, name: "תרגיל 1", duedate: 4102444800, intro: "<p>Solve <b>1-3</b></p>", introattachments: [] }] }] });
      case "mod_assign_get_submission_status":
        return send({ lastattempt: { submission: { status: "new" }, gradingstatus: "notgraded" } });
      case "core_calendar_get_action_events_by_timesort":
        return send({ events: [{ id: 1, name: "תרגיל 1 is due", timesort: Math.floor(Date.now() / 1000) + 3600, modulename: "assign", course: { id: 101, fullname: "מכניקה" } }, { id: 3, name: "גיליון 8 is due", timesort: Math.floor(Date.now() / 1000) + 7200, modulename: "assign", course: { id: 102, fullname: "חדו\"א" } }] });
      case "core_calendar_get_calendar_events":
        assert.equal(p.get("events[courseids][0]"), "101");
        return send({ events: [{ id: 2, name: "Midterm", timestart: Math.floor(Date.now() / 1000) + 7200, eventtype: "course" }] });
      case "mod_forum_get_forums_by_courses":
        return send([{ id: 30, course: 101, type: "news", name: "Announcements" }]);
      case "mod_forum_get_forum_discussions":
        return send({ discussions: [{ discussion: 77, name: "Welcome", message: "<p>Hello</p>", userfullname: "Lecturer", created: 1790000000 }] });
      case "gradereport_user_get_grade_items":
        return send({ usergrades: [{ gradeitems: [{ itemname: "תרגיל 1", itemtype: "mod", gradeformatted: "95.00", rangeformatted: "0–100" }] }] });
      case "mod_lti_get_tool_launch_data":
      {
        const tools: Record<string, string> = { "40": "/webwork2/calc", "41": "/zoom/launch", "42": "/webwork2/broken" };
        const path = tools[p.get("toolid") ?? ""];
        assert.ok(path, "unknown toolid");
        return send({ endpoint: `http://127.0.0.1:${(fake.address() as AddressInfo).port}${path}`, parameters: [{ name: "lti_version", value: "LTI-1p0" }, { name: "lti_message_type", value: "basic-lti-launch-request" }, { name: "user_id", value: "7" }, { name: "oauth_signature", value: "sig" }] });
      }
      default:
        return send({ exception: "x", errorcode: "notimplemented", message: p.get("wsfunction") });
    }
  }
  if (url.pathname === "/external/lec_01.pdf") {
    res.setHeader("content-type", "application/pdf");
    return res.end(SAMPLE_PDF);
  }
  if (url.pathname === "/external/course/assignments/") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    return res.end('<table><tr><td><a href="hw/hw1/ex1.zip">hw/hw1/ex1.zip</a></td></tr><tr><td><a href="#top">top</a> <a href="javascript:void(0)">menu</a></td></tr></table>');
  }
  if (url.pathname === "/external/course/assignments/hw/hw1/ex1.zip") {
    const zip = new JSZip();
    zip.file("ex1/ex1.pdf", SAMPLE_PDF);
    zip.file("ex1/ex1_skeleton.py", "def add(a, b):\n    pass  # TODO\n");
    zip.file("ex1/photo.png", Buffer.from([137, 80, 78, 71]));
    zip.file("__MACOSX/ex1/._ex1.pdf", "junk");
    res.setHeader("content-type", "application/zip");
    return res.end(await zip.generateAsync({ type: "nodebuffer" }));
  }
  if (url.pathname.startsWith("/zoom/")) {
    zoomLaunched = true;
    return send("zoom");
  }
  if (url.pathname === "/webwork2/calc") {
    // Adds the trailing slash the way some servers do, keeping the POST.
    res.statusCode = 308;
    res.setHeader("location", "/webwork2/calc/");
    return res.end();
  }
  if (url.pathname === "/webwork2/calc/" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.ok(!raw.includes(TOKEN));
    if (new URLSearchParams(raw).get("oauth_signature") !== "sig") { res.setHeader("content-type", "text/html"); return res.end('<form><input name="user"><input type="password" name="passwd"></form>'); }
    // A page that only posts a hidden form onward, as some tools do after a launch.
    res.setHeader("content-type", "text/html");
    return res.end('<body onload="document.forms[0].submit()"><form action="/webwork2/calc/session" method="post"><input type="hidden" name="key" value="k1"><input type="submit" value="Continue"></form></body>');
  }
  if (url.pathname === "/webwork2/calc/session" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.equal(new URLSearchParams(raw).get("key"), "k1");
    res.statusCode = 302;
    res.setHeader("set-cookie", "WeBWorKSession=abc; Path=/; HttpOnly; Secure");
    res.setHeader("location", "/webwork2/calc/set1/");
    return res.end();
  }
  if (url.pathname === "/webwork2/calc/set1/") {
    if (req.headers.cookie !== "WeBWorKSession=abc") { res.statusCode = 403; return res.end("no session"); }
    res.setHeader("content-type", "text/html");
    return res.end("<h1>set1</h1><p>This homework set opened 11/01/2026 at 08:00am IST.</p><p>Due 12/20/2026 at 11:59pm IST.</p><p>Problem 1</p>");
  }
  if (url.pathname === "/webwork2/broken") {
    res.setHeader("content-type", "text/html");
    return res.end('<p>You are not logged in.</p><form method="post"><input name="user"><input type="password" name="passwd"></form>');
  }
  if (url.pathname === "/external/moved") {
    res.statusCode = 302;
    res.setHeader("location", "/external/lec_01.pdf");
    return res.end();
  }
  if (url.pathname === "/external/private") {
    res.statusCode = 302;
    res.setHeader("location", "/login?next=/x.pdf");
    return res.end();
  }
  if (url.pathname.startsWith("/2026/webservice/pluginfile.php/")) {
    if (url.searchParams.get("token") !== TOKEN) return send({ error: "Invalid token" });
    return send("print('hello mechanics')\n", "text/x-python");
  }
  res.statusCode = 404;
  res.end();
});

await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
const port = (fake.address() as AddressInfo).port;
process.env.MOODLE_URL = `http://localhost:${port}/2026/`;
process.env.MOODLE_TOKEN = TOKEN;
process.env.MCP_SECRET = SECRET;
process.env.ALLOW_HTTP_FOR_TESTS = "1";

const { POST, GET } = await import("../app/mcp/[secret]/route");
const home = await import("../app/route");

let nextId = 1;
async function rpc(method: string, params: unknown = {}, secret = SECRET) {
  const req = new Request(`http://localhost/mcp/${secret}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const res = await POST(req, { params: Promise.resolve({ secret }) });
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc("tools/call", { name, arguments: args });
  const result = (body as { result: { content: { type: string; text?: string }[]; isError?: boolean } }).result;
  return { text: result.content.map((c) => c.text ?? `[${c.type}]`).join("\n"), isError: !!result.isError };
}

let failures = 0;
async function check(label: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`ok   ${label}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${label}\n     ${(err as Error).message}`);
  }
}

await check("wrong secret gets 404", async () => {
  const r = await rpc("tools/list", {}, "wrong-secret-wrong-secret-wrong");
  assert.equal(r.status, 404);
});
await check("GET with secret gets 405", async () => {
  const res = await GET(new Request(`http://localhost/mcp/${SECRET}`), { params: Promise.resolve({ secret: SECRET }) });
  assert.equal(res.status, 405);
});
await check("initialize", async () => {
  const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(r.status, 200);
  assert.equal((r.body as any).result.serverInfo.name, "tau-moodle");
});
await check("tools/list has 10 read-only tools", async () => {
  const r = await rpc("tools/list");
  const tools = (r.body as any).result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
  assert.deepEqual(tools.map((t) => t.name).sort(), ["download_file", "get_course_contents", "get_grades", "get_webwork_dates", "list_assignments", "list_courses", "read_file", "read_forums", "search_files", "upcoming_deadlines"]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
});
await check("list_courses hides old courses", async () => {
  const r = await call("list_courses");
  assert.ok(r.text.includes("מכניקה") && !r.text.includes("Old course"), r.text);
  assert.ok(r.text.includes("חדו"), "a course with something due ahead stays listed: " + r.text);
});
await check("get_course_contents lists files without the token", async () => {
  const r = await call("get_course_contents", { course_id: 101 });
  assert.ok(r.text.includes("lecture1.py") && r.text.includes("Intro & kinematics"), r.text);
  assert.ok(!r.text.includes(TOKEN));
});
await check("read_file reads a course file", async () => {
  const r = await call("read_file", { file_url: `http://localhost:${port}/2026/pluginfile.php/1/mod_resource/content/1/lecture1.py` });
  assert.ok(r.text.includes("hello mechanics"), r.text);
});
await check("read_file never sends the token to another host", async () => {
  // Same path as a real Moodle file, but on a different host: fetched as an external link, without the token.
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/2026/webservice/pluginfile.php/1/mod_resource/content/1/lecture1.py` });
  assert.ok(!r.text.includes("hello mechanics") && r.text.includes("Invalid token"), r.text);
});
await check("read_file refuses non-file paths on Moodle", async () => {
  const r = await call("read_file", { file_url: `http://localhost:${port}/2026/webservice/rest/server.php` });
  assert.ok(r.isError, r.text);
});
await check("list_assignments with status", async () => {
  const r = await call("list_assignments");
  assert.ok(r.text.includes("Solve 1-3") && r.text.includes('"submission": "new"'), r.text);
});
await check("upcoming_deadlines merges calendar events", async () => {
  const r = await call("upcoming_deadlines", { days: 7 });
  assert.ok(r.text.includes("is due") && r.text.includes("Midterm"), r.text);
});
await check("read_forums", async () => {
  const r = await call("read_forums", { course_id: 101 });
  assert.ok(r.text.includes("announcements") && r.text.includes("Hello"), r.text);
});
await check("search_files", async () => {
  const r = await call("search_files", { query: "הרצאה" });
  assert.ok(r.text.includes("lecture1.py"), r.text);
});
await check("get_grades", async () => {
  const r = await call("get_grades", { course_id: 101 });
  assert.ok(r.text.includes("95.00"), r.text);
});
await check("bad token gives a clear error", async () => {
  process.env.MOODLE_TOKEN = "wrong";
  const r = await call("list_courses");
  process.env.MOODLE_TOKEN = TOKEN;
  assert.ok(r.isError && r.text.includes("invalidtoken"), r.text);
});

await check("browser GET with the right secret checks Moodle", async () => {
  const res = await GET(new Request(`http://localhost/mcp/${SECRET}`, { headers: { accept: "text/html" } }), { params: Promise.resolve({ secret: SECRET }) });
  const html = await res.text();
  assert.ok(res.status === 200 && html.includes("הקונקטור עובד") && html.includes("Test Student"), html);
  assert.ok(!html.includes(TOKEN) && !html.includes(SECRET));
});
await check("browser GET with a wrong secret explains the mismatch", async () => {
  const res = await GET(new Request("http://localhost/mcp/nope", { headers: { accept: "text/html" } }), { params: Promise.resolve({ secret: "nope" }) });
  const html = await res.text();
  assert.ok(res.status === 404 && html.includes("לא זהה"), html);
});
await check("secret with stray spaces in Vercel still matches", async () => {
  process.env.MCP_SECRET = `  ${SECRET}\n`;
  const r = await rpc("tools/list");
  process.env.MCP_SECRET = SECRET;
  assert.equal(r.status, 200);
});
await check("short MCP_SECRET is reported on the home page", async () => {
  process.env.MCP_SECRET = "short";
  const html = await home.GET().text();
  process.env.MCP_SECRET = SECRET;
  assert.ok(html.includes("קצר מדי") && !html.includes(TOKEN), html);
});
await check("POST without the full Accept header still works", async () => {
  const req = new Request(`http://localhost/mcp/${SECRET}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 999, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  const res = await POST(req, { params: Promise.resolve({ secret: SECRET }) });
  assert.equal(res.status, 200);
});

await check("Moodle calls ask for filtered text", async () => {
  assert.ok(sawFilterSetting);
});
await check("read_file reads an external PDF without sending the token", async () => {
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/external/lec_01.pdf` });
  assert.ok(!r.isError && r.text.includes("vector spaces"), r.text);
});
await check("read_file follows a redirect on an external site", async () => {
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/external/moved` });
  assert.ok(!r.isError && r.text.includes("vector spaces"), r.text);
});
await check("read_file stops at a sign-in redirect", async () => {
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/external/private` });
  assert.ok(r.isError && r.text.includes("sign-in"), r.text);
});
await check("read_file explains SharePoint links need a sign-in", async () => {
  const r = await call("read_file", { file_url: "https://tauex-my.sharepoint.com/:f:/g/personal/x/abc" });
  assert.ok(r.isError && r.text.includes("sign-in"), r.text);
});
await check("helpers: private addresses, Drive links, HTML links", async () => {
  const ext = await import("../lib/external");
  const { htmlToText } = await import("../lib/extract");
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "172.20.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) assert.ok(ext.isPrivateAddress(ip), ip);
  for (const ip of ["9.8.8.8", "132.66.1.1", "2606:4700::1111"]) assert.ok(!ext.isPrivateAddress(ip), ip);
  assert.equal(ext.directDownloadUrl(new URL("https://drive.google.com/file/d/ABC123/view?usp=sharing")).toString(), "https://drive.google.com/uc?export=download&id=ABC123");
  assert.equal(htmlToText('<p>See <a href="https://x.org/notes.pdf">notes</a></p>'), "See notes (https://x.org/notes.pdf)");
  assert.equal(htmlToText('<a href="lec_02.pdf">Lecture 2</a>', "https://x.org/la/index.html"), "Lecture 2 (https://x.org/la/lec_02.pdf)");
  assert.equal(htmlToText('<a href="lec_02.pdf">Lecture 2</a>'), "Lecture 2");
  assert.equal(htmlToText(`<a href="javascript:change_tab('assignments')">Assignments</a>`, "https://x.org/py/"), 'Assignments (tab "assignments", probably at https://x.org/py/assignments.html)');
  assert.equal(htmlToText('<a href="javascript:void(0)">menu</a> &middot; &times;<!-- old -->', "https://x.org/py/"), "menu · ×");
});
await check("read_file spells out relative links on an external page", async () => {
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/external/course/assignments/` });
  assert.ok(r.text.includes(`(http://127.0.0.1:${port}/external/course/assignments/hw/hw1/ex1.zip)`), r.text);
  assert.ok(!r.text.includes("javascript:") && !r.text.includes("#top"), r.text);
});
await check("read_file reads the files inside a zip", async () => {
  const r = await call("read_file", { file_url: `http://127.0.0.1:${port}/external/course/assignments/hw/hw1/ex1.zip` });
  assert.ok(r.text.includes("Lecture one: vector spaces"), r.text);
  assert.ok(r.text.includes("def add(a, b)"), r.text);
  assert.ok(r.text.includes("1 file(s) inside") && !r.text.includes("__MACOSX"), r.text);
});
const download = await import("../app/download/[name]/route");
async function rawCall(name: string, args: Record<string, unknown>) {
  const { body } = await rpc("tools/call", { name, arguments: args });
  return (body as { result: { content: { type: string; text?: string; resource?: { blob: string; mimeType: string } }[]; isError?: boolean } }).result;
}
await check("download_file gives a working link without the token", async () => {
  const r = await rawCall("download_file", { file_url: `http://127.0.0.1:${port}/external/lec_01.pdf` });
  const info = JSON.parse(r.content[0].text!);
  assert.ok(info.download_url.startsWith("http://localhost/download/lec_01.pdf?p="), info.download_url);
  assert.ok(!info.download_url.includes(TOKEN) && !Buffer.from(new URL(info.download_url).searchParams.get("p")!, "base64url").toString().includes(TOKEN));
  const res = await download.GET(new Request(info.download_url));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition")!, /attachment; filename="lec_01.pdf"/);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(SAMPLE_PDF));
});
await check("download link fetches Moodle files with the token on the server side", async () => {
  const r = await rawCall("download_file", { file_url: `http://localhost:${port}/2026/webservice/pluginfile.php/1/mod_resource/content/1/lecture1.py` });
  const info = JSON.parse(r.content[0].text!);
  assert.ok(!info.download_url.includes(TOKEN));
  const res = await download.GET(new Request(info.download_url));
  assert.equal(await res.text(), "print('hello mechanics')\n");
});
await check("download_file can return the file itself", async () => {
  const r = await rawCall("download_file", { file_url: `http://127.0.0.1:${port}/external/lec_01.pdf`, include_file: true });
  const res = r.content.find((c) => c.type === "resource")!.resource!;
  assert.equal(res.mimeType, "application/pdf");
  assert.ok(Buffer.from(res.blob, "base64").equals(SAMPLE_PDF));
});
await check("tampered or expired download links are refused", async () => {
  const links = await import("../lib/links");
  const good = new URL(links.makeDownloadLink("http://localhost", `http://127.0.0.1:${port}/external/lec_01.pdf`, "a.pdf").url);
  const other = Buffer.from(JSON.stringify({ u: "http://127.0.0.1:1/x", e: 9e9 })).toString("base64url");
  const tampered = new URL(good); tampered.searchParams.set("p", other);
  assert.equal((await download.GET(new Request(tampered.toString()))).status, 403);
  const old = new URL(links.makeDownloadLink("http://localhost", `http://127.0.0.1:${port}/external/lec_01.pdf`, "a.pdf", Date.now() - 2 * 3600_000).url);
  assert.equal((await download.GET(new Request(old.toString()))).status, 410);
  assert.equal((await download.GET(new Request("http://localhost/download/a.pdf"))).status, 403);
});
await check("get_webwork_dates opens the WebWork set and finds its dates", async () => {
  const r = await call("get_webwork_dates", { course_id: 101 });
  assert.ok(r.text.includes("Due 12/20/2026 at 11:59pm IST") && r.text.includes("opened 11/01/2026"), r.text);
  assert.ok(!r.text.includes("Problem 1"), r.text);
  assert.ok(!r.text.includes("ZOOM") && !zoomLaunched, "Zoom must not be launched: " + r.text);
  assert.ok(r.text.includes("did not accept the launch") && r.text.includes("LTI-1p0") && r.text.includes("POST /webwork2/broken -> 200"), r.text);
});
await check("dateLines keeps only lines with dates", async () => {
  const { dateLines } = await import("../lib/lti");
  assert.deepEqual(dateLines("Welcome\nThis set closes on Dec 20 at 11:59pm\nScore: 3/10\nמועד הגשה: 27.12.2026"), ["This set closes on Dec 20 at 11:59pm", "מועד הגשה: 27.12.2026"]);
});
await check("external private-network links are refused outside tests", async () => {
  const ext = await import("../lib/external");
  await assert.rejects(ext.downloadExternal("http://127.0.0.1:1/x.pdf", 1000), /private network/);
});

fake.close();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
