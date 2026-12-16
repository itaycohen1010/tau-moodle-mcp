// Local check against a fake Moodle: `npm test`. Uses no real account or token.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";

const SECRET = "test-secret-0123456789abcdefghij";
const TOKEN = "fake-token-for-tests";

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
        ]);
      case "core_course_get_contents":
        return send([
          { id: 1, name: "שבוע 1", section: 1, summary: "<p>Intro &amp; kinematics</p>", modules: [
            { id: 501, name: "הרצאה 1", modname: "resource", url: `${base}/mod/resource/view.php?id=501`, contents: [
              { type: "file", filename: "lecture1.py", filesize: 30, fileurl: `${base}/webservice/pluginfile.php/1/mod_resource/content/1/lecture1.py?forcedownload=1`, timemodified: 1790000000, mimetype: "text/x-python" },
            ] },
            { id: 502, name: "תרגיל 1", modname: "assign", url: `${base}/mod/assign/view.php?id=502` },
          ] },
        ]);
      case "mod_assign_get_assignments":
        assert.equal(p.get("courseids[0]"), "101");
        return send({ courses: [{ id: 101, fullname: "מכניקה", assignments: [{ id: 9, cmid: 502, course: 101, name: "תרגיל 1", duedate: 4102444800, intro: "<p>Solve <b>1-3</b></p>", introattachments: [] }] }] });
      case "mod_assign_get_submission_status":
        return send({ lastattempt: { submission: { status: "new" }, gradingstatus: "notgraded" } });
      case "core_calendar_get_action_events_by_timesort":
        return send({ events: [{ id: 1, name: "תרגיל 1 is due", timesort: Math.floor(Date.now() / 1000) + 3600, modulename: "assign", course: { fullname: "מכניקה" } }] });
      case "core_calendar_get_calendar_events":
        assert.equal(p.get("events[courseids][0]"), "101");
        return send({ events: [{ id: 2, name: "Midterm", timestart: Math.floor(Date.now() / 1000) + 7200, eventtype: "course" }] });
      case "mod_forum_get_forums_by_courses":
        return send([{ id: 30, course: 101, type: "news", name: "Announcements" }]);
      case "mod_forum_get_forum_discussions":
        return send({ discussions: [{ discussion: 77, name: "Welcome", message: "<p>Hello</p>", userfullname: "Lecturer", created: 1790000000 }] });
      case "gradereport_user_get_grade_items":
        return send({ usergrades: [{ gradeitems: [{ itemname: "תרגיל 1", itemtype: "mod", gradeformatted: "95.00", rangeformatted: "0–100" }] }] });
      default:
        return send({ exception: "x", errorcode: "notimplemented", message: p.get("wsfunction") });
    }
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
await check("tools/list has 8 read-only tools", async () => {
  const r = await rpc("tools/list");
  const tools = (r.body as any).result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_course_contents", "get_grades", "list_assignments", "list_courses", "read_file", "read_forums", "search_files", "upcoming_deadlines"]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
});
await check("list_courses hides old courses", async () => {
  const r = await call("list_courses");
  assert.ok(r.text.includes("מכניקה") && !r.text.includes("Old course"), r.text);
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
await check("read_file refuses another host", async () => {
  const r = await call("read_file", { file_url: "https://evil.example/2026/webservice/pluginfile.php/1/x.pdf" });
  assert.ok(r.isError && r.text.includes("Only files from this Moodle site"), r.text);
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

fake.close();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
