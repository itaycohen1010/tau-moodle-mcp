import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Moodle, MoodleError } from "./moodle";
import { extract, htmlToText, page, truncate } from "./extract";
import { downloadExternal } from "./external";
import { LINK_TTL_SECONDS, makeDownloadLink } from "./links";
import { dateLines, openLtiActivity } from "./lti";

const MAX_FILE_BYTES = 25_000_000;
const MAX_INLINE_FILE_BYTES = 5_000_000;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// ---- Moodle response shapes (only the fields used here) ----
interface Course { id: number; shortname: string; fullname: string; startdate?: number; enddate?: number; lastaccess?: number; progress?: number | null; hidden?: boolean }
interface ContentFile { type: string; filename: string; filepath?: string; filesize?: number; fileurl?: string; timemodified?: number; mimetype?: string }
interface Module { id: number; instance?: number; name: string; modname: string; url?: string; description?: string; uservisible?: boolean; contents?: ContentFile[]; dates?: { label: string; timestamp: number }[] }
interface Section { id: number; name: string; section: number; summary?: string; uservisible?: boolean; modules: Module[] }
interface Assignment { id: number; cmid: number; course: number; name: string; duedate: number; cutoffdate?: number; allowsubmissionsfromdate?: number; intro?: string; introattachments?: ContentFile[] }
interface ForumInfo { id: number; course: number; type: string; name: string; cmid?: number; numdiscussions?: number }
interface Attachment { filename: string; fileurl?: string; url?: string; filesize?: number }

// ---- helpers ----
export function israelTime(ts: number | undefined | null): string | undefined {
  if (!ts) return undefined;
  return new Date(ts * 1000).toLocaleString("sv-SE", { timeZone: "Asia/Jerusalem" }).slice(0, 16);
}

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0))) as Partial<T>;
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 1) }] };
}

function fail(err: unknown) {
  const message = err instanceof MoodleError ? err.message : `Unexpected error: ${(err as Error)?.message ?? String(err)}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

function fileEntry(f: ContentFile) {
  return compact({
    filename: f.filename,
    file_url: f.fileurl ? stripToken(f.fileurl) : undefined,
    size_kb: f.filesize ? Math.round(f.filesize / 1024) : undefined,
    type: f.mimetype,
    modified: israelTime(f.timemodified),
  });
}

function attachmentEntry(a: Attachment) {
  const u = a.fileurl ?? a.url;
  return compact({ filename: a.filename, file_url: u ? stripToken(u) : undefined, size_kb: a.filesize ? Math.round(a.filesize / 1024) : undefined });
}

function stripToken(u: string): string {
  try {
    const url = new URL(u);
    url.searchParams.delete("token");
    return url.toString();
  } catch {
    return u;
  }
}

async function currentCourses(m: Moodle, includePast: boolean): Promise<Course[]> {
  const { userid } = await m.siteInfo();
  const courses = await m.call<Course[]>("core_enrol_get_users_courses", { userid });
  if (includePast) return courses;
  const now = Date.now() / 1000;
  const cutoff = now - 30 * 86400;
  // Some courses carry an end date that has passed while they still run, so a course also counts
  // as current when the student opened it lately or it has something due ahead.
  const withDeadlines = new Set<number>();
  try {
    const due = await m.call<{ events: { course?: { id: number } }[] }>("core_calendar_get_action_events_by_timesort", {
      timesortfrom: Math.floor(now), limitnum: 50, limittononsuspendedevents: true,
    });
    for (const e of due.events) if (e.course?.id) withDeadlines.add(e.course.id);
  } catch {
    // Without deadlines, the dates alone decide.
  }
  return courses.filter((c) => !c.enddate || c.enddate > cutoff || (c.lastaccess ?? 0) > cutoff || withDeadlines.has(c.id));
}

function moduleEntry(mod: Module) {
  const files = (mod.contents ?? []).filter((c) => c.type === "file").map(fileEntry);
  const links = (mod.contents ?? []).filter((c) => c.type === "url").map((c) => c.fileurl).filter(Boolean);
  return compact({
    module_id: mod.id,
    name: mod.name,
    type: mod.modname,
    page_url: mod.url,
    description: mod.description ? truncate(htmlToText(mod.description), 600) : undefined,
    dates: mod.dates?.map((d) => `${d.label} ${israelTime(d.timestamp)}`),
    files,
    external_links: links,
    hidden_from_you: mod.uservisible === false ? true : undefined,
  });
}

async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

// ---- server ----
export function buildServer(moodle: Moodle, opts: { publicOrigin?: string } = {}): McpServer {
  const server = new McpServer(
    { name: "tau-moodle", version: "0.1.0" },
    {
      instructions:
        "Read-only access to the student's Tel Aviv University Moodle. Start with list_courses, then get_course_contents to see lectures, exercises and files, and read_file with a file_url to read a file. Times are Israel time. Nothing here can submit, post or change anything in Moodle.",
    },
  );

  server.registerTool(
    "list_courses",
    {
      title: "List my courses",
      description: "Lists the courses the student is enrolled in on Moodle, with course ids for the other tools. By default only current courses: no end date or ended less than 30 days ago, opened in the last 30 days, or with something due ahead.",
      inputSchema: { include_past: z.boolean().optional().describe("Also list courses that ended more than 30 days ago.") },
      annotations: READ_ONLY,
    },
    async ({ include_past }) => {
      try {
        const info = await moodle.siteInfo();
        const courses = await currentCourses(moodle, include_past ?? false);
        return json({
          student: info.fullname,
          site: info.sitename,
          courses: courses.map((c) =>
            compact({ course_id: c.id, name: c.fullname, short_name: c.shortname, starts: israelTime(c.startdate), ends: israelTime(c.enddate), progress_percent: c.progress ?? undefined, last_opened: israelTime(c.lastaccess) }),
          ),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_course_contents",
    {
      title: "Course contents",
      description: "Shows a course's sections (weeks/topics) with every activity and resource in them: lectures, exercises, assignments, pages, folders and links. File entries include a file_url, and link activities include external_links; both can be passed to read_file. Assignment files (the exercise sheet itself) are listed by list_assignments.",
      inputSchema: {
        course_id: z.number().int().describe("Course id from list_courses."),
        section_number: z.number().int().optional().describe("Only this section (0 is the general section at the top)."),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, section_number }) => {
      try {
        const sections = await moodle.call<Section[]>("core_course_get_contents", { courseid: course_id });
        const picked = section_number === undefined ? sections : sections.filter((s) => s.section === section_number);
        return json(
          picked.map((s) =>
            compact({
              section_number: s.section,
              name: s.name,
              summary: s.summary ? truncate(htmlToText(s.summary), 800) : undefined,
              items: s.modules.map(moduleEntry),
            }),
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a Moodle file",
      description:
        "Downloads a course file and returns its text: PDF, Word (docx), PowerPoint (pptx), Jupyter notebooks, Python and other code or text files, zip bundles (the files inside are read one by one), and HTML pages (with every link on the page spelled out as a full address, so linked files can be read next; on course websites whose menu tabs run page code, each tab shows where its own page probably is). Small images come back as images. Long files come in parts; use offset to read on. Accepts a file_url from this Moodle site, or an external link that a course points to (external_links, or a link inside a description or page), such as lecture notes on a lecturer's own website or a public Google Drive file. Links that need a sign-in (SharePoint, OneDrive, Panopto) can't be read.",
      inputSchema: {
        file_url: z.string().describe("A file_url or external link returned by get_course_contents, list_assignments, read_forums or search_files."),
        offset: z.number().int().min(0).optional().describe("Character offset to start from, for reading a long file in parts."),
        max_chars: z.number().int().min(1000).max(100_000).optional().describe("How many characters to return (default 40000)."),
      },
      annotations: READ_ONLY,
    },
    async ({ file_url, offset, max_chars }) => {
      try {
        const file = moodle.isMoodleHost(file_url)
          ? { ...(await moodle.downloadFile(file_url, MAX_FILE_BYTES)), finalUrl: file_url }
          : await downloadExternal(file_url, MAX_FILE_BYTES, { allowPrivate: process.env.ALLOW_HTTP_FOR_TESTS === "1" });
        const result = await extract(file.bytes, file.filename, file.contentType, file.finalUrl);
        if (result.kind === "image") {
          return { content: [{ type: "image" as const, data: result.base64, mimeType: result.mimeType }] };
        }
        if (result.kind === "unsupported") {
          return { content: [{ type: "text" as const, text: `${file.filename}: ${result.note}` }] };
        }
        const header = `File: ${file.filename}${result.note ? `\nNote: ${result.note}` : ""}\n\n`;
        return { content: [{ type: "text" as const, text: header + page(result.text, offset ?? 0, max_chars ?? 40_000) }] };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "download_file",
    {
      title: "Download a course file",
      description:
        `Gets the file itself, not its text: returns a private download link that works for ${LINK_TTL_SECONDS / 60} minutes and saves the file under its own name when opened (give it to the student, e.g. to open or save a homework PDF). The link never contains the Moodle key. Set include_file to also get the file's bytes back as an embedded resource (files up to ${MAX_INLINE_FILE_BYTES / 1e6} MB), for a client that can save or attach it. Takes the same file_url or external link as read_file.`,
      inputSchema: {
        file_url: z.string().describe("A file_url or external link returned by get_course_contents, list_assignments, read_forums or search_files."),
        include_file: z.boolean().optional().describe("Also return the file's bytes as an embedded resource (up to 5 MB)."),
      },
      annotations: READ_ONLY,
    },
    async ({ file_url, include_file }) => {
      try {
        if (!opts.publicOrigin) throw new MoodleError("Download links aren't available here.");
        const file = moodle.isMoodleHost(file_url)
          ? await moodle.downloadFile(file_url, MAX_FILE_BYTES)
          : await downloadExternal(file_url, MAX_FILE_BYTES, { allowPrivate: process.env.ALLOW_HTTP_FOR_TESTS === "1" });
        const link = makeDownloadLink(opts.publicOrigin, file_url, file.filename);
        const info = {
          filename: file.filename,
          size_kb: Math.round(file.bytes.byteLength / 1024),
          type: file.contentType,
          download_url: link.url,
          link_expires: israelTime(Math.floor(link.expires.getTime() / 1000)),
        };
        const content: ({ type: "text"; text: string } | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } })[] = [
          { type: "text", text: JSON.stringify(info, null, 1) },
        ];
        if (include_file) {
          if (file.bytes.byteLength > MAX_INLINE_FILE_BYTES) {
            content.push({ type: "text", text: `The file is ${(file.bytes.byteLength / 1e6).toFixed(1)} MB, too large to send back inline; use the download link.` });
          } else {
            content.push({ type: "resource", resource: { uri: link.url, mimeType: file.contentType || "application/octet-stream", blob: Buffer.from(file.bytes).toString("base64") } });
          }
        }
        return { content };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_webwork_dates",
    {
      title: "WebWork due dates",
      description:
        "WebWork exercises run outside Moodle (type lti), and Moodle holds no due dates for them. This opens each WebWork exercise as the student, the same way tapping it in the Moodle app does, and returns the lines of its page that give dates (due, open, close) plus the start of the page. It only views the page and submits nothing. Give a course_id, and optionally one module_id from get_course_contents.",
      inputSchema: {
        course_id: z.number().int().describe("Course id from list_courses."),
        module_id: z.number().int().optional().describe("Only this activity (module_id of an lti item in get_course_contents)."),
      },
      annotations: { ...READ_ONLY, idempotentHint: false, openWorldHint: true },
    },
    async ({ course_id, module_id }) => {
      try {
        const sections = await moodle.call<Section[]>("core_course_get_contents", { courseid: course_id });
        const ltis = sections
          .flatMap((s) => s.modules)
          .filter((mod) => mod.modname === "lti" && mod.uservisible !== false && mod.instance && (!module_id || mod.id === module_id));
        if (ltis.length === 0) return json({ note: "This course has no external (lti) exercises" + (module_id ? " with that module_id." : ".") });
        const results = await inBatches(ltis.slice(0, 20), 4, async (mod) => {
          try {
            const page = await openLtiActivity(moodle, mod.instance!, { allowPrivate: process.env.ALLOW_HTTP_FOR_TESTS === "1", onlyTools: /webwork/i });
            if (!page) return undefined;
            const dates = dateLines(page.text);
            return compact({
              module_id: mod.id,
              name: mod.name,
              dates,
              page_start: dates.length ? undefined : truncate(page.text.replace(/\n{2,}/g, "\n"), 700),
            });
          } catch (err) {
            return { module_id: mod.id, name: mod.name, error: err instanceof MoodleError ? err.message : `Could not open it (${(err as Error)?.name ?? "error"}).` };
          }
        });
        const found = results.filter((r) => r !== undefined);
        if (found.length === 0) return json({ note: "None of this course's external exercises is a WebWork exercise." });
        return json(found);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "list_assignments",
    {
      title: "Assignments",
      description: "Lists assignments (exercises to submit) with due dates, instructions, attached files and the student's submission and grading status.",
      inputSchema: {
        course_id: z.number().int().optional().describe("One course; leave out for all current courses."),
        only_open: z.boolean().optional().describe("Only assignments whose due date has not passed (or have none)."),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, only_open }) => {
      try {
        const courseIds = course_id ? [course_id] : (await currentCourses(moodle, false)).map((c) => c.id);
        if (courseIds.length === 0) return json([]);
        const res = await moodle.call<{ courses: { id: number; fullname: string; assignments: Assignment[] }[] }>("mod_assign_get_assignments", { courseids: courseIds });
        const now = Date.now() / 1000;
        const rows = res.courses.flatMap((c) => c.assignments.map((a) => ({ course: c.fullname, a })));
        const picked = only_open ? rows.filter(({ a }) => !a.duedate || a.duedate > now) : rows;
        picked.sort((x, y) => (x.a.duedate || Infinity) - (y.a.duedate || Infinity));

        const withStatus = await inBatches(picked.slice(0, 60), 8, async ({ course, a }) => {
          let status: Record<string, unknown> | undefined;
          try {
            const s = await moodle.call<{
              lastattempt?: { submission?: { status?: string; timemodified?: number }; gradingstatus?: string };
              feedback?: { gradefordisplay?: string };
            }>("mod_assign_get_submission_status", { assignid: a.id });
            status = compact({
              submission: s.lastattempt?.submission?.status,
              submitted_at: s.lastattempt?.submission?.status === "submitted" ? israelTime(s.lastattempt?.submission?.timemodified) : undefined,
              grading: s.lastattempt?.gradingstatus,
              grade: s.feedback?.gradefordisplay ? htmlToText(s.feedback.gradefordisplay) : undefined,
            });
          } catch {
            status = undefined;
          }
          return compact({
            assignment_id: a.id,
            module_id: a.cmid,
            course,
            name: a.name,
            opens: israelTime(a.allowsubmissionsfromdate),
            due: israelTime(a.duedate),
            cutoff: israelTime(a.cutoffdate),
            instructions: a.intro ? truncate(htmlToText(a.intro), 1500) : undefined,
            files: (a.introattachments ?? []).map(fileEntry),
            status,
          });
        });
        return json(withStatus);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "upcoming_deadlines",
    {
      title: "Upcoming deadlines",
      description: "What is due or scheduled in the coming days across all courses: assignment and quiz deadlines plus course and personal calendar events (such as exams).",
      inputSchema: { days: z.number().int().min(1).max(120).optional().describe("How many days ahead to look (default 14).") },
      annotations: READ_ONLY,
    },
    async ({ days }) => {
      try {
        const now = Math.floor(Date.now() / 1000);
        const to = now + (days ?? 14) * 86400;
        const action = await moodle.call<{ events: { id: number; name: string; timesort: number; modulename?: string; url?: string; course?: { fullname: string }; overdue?: boolean }[] }>(
          "core_calendar_get_action_events_by_timesort",
          { timesortfrom: now, timesortto: to, limitnum: 50, limittononsuspendedevents: true },
        );
        const seen = new Set<number>();
        const items = action.events.map((e) => {
          seen.add(e.id);
          return compact({ when: israelTime(e.timesort), what: e.name, course: e.course?.fullname, kind: e.modulename, link: e.url, overdue: e.overdue || undefined, _t: e.timesort });
        });

        try {
          const courseIds = (await currentCourses(moodle, false)).map((c) => c.id);
          const other = await moodle.call<{ events: { id: number; name: string; timestart: number; eventtype: string; modulename?: string; courseid?: number; description?: string }[] }>(
            "core_calendar_get_calendar_events",
            { events: { courseids: courseIds }, options: { userevents: true, siteevents: true, timestart: now, timeend: to } },
          );
          for (const e of other.events) {
            if (seen.has(e.id) || e.modulename) continue;
            items.push(compact({ when: israelTime(e.timestart), what: e.name, kind: `${e.eventtype} event`, details: e.description ? truncate(htmlToText(e.description), 300) : undefined, _t: e.timestart }));
          }
        } catch {
          // Calendar events are optional; deadlines above are enough.
        }
        items.sort((a, b) => (a._t as number) - (b._t as number));
        return json(items.map(({ _t, ...rest }) => rest));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "read_forums",
    {
      title: "Course announcements and forums",
      description: "Reads a course's forums, including the announcements (news) forum. Without discussion_id it lists the latest discussions with their opening message; with discussion_id it returns the whole discussion.",
      inputSchema: {
        course_id: z.number().int().describe("Course id from list_courses."),
        discussion_id: z.number().int().optional().describe("Read every post in this discussion."),
        forum_id: z.number().int().optional().describe("Only this forum."),
        limit: z.number().int().min(1).max(50).optional().describe("Discussions per forum (default 10)."),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, discussion_id, forum_id, limit }) => {
      try {
        if (discussion_id !== undefined) {
          const res = await moodle.call<{ posts: { id: number; subject: string; message: string; author?: { fullname?: string }; timecreated: number; attachments?: Attachment[] }[] }>(
            "mod_forum_get_discussion_posts",
            { discussionid: discussion_id },
          );
          const posts = [...res.posts].sort((a, b) => a.timecreated - b.timecreated);
          return json(posts.map((p) => compact({ subject: p.subject, author: p.author?.fullname, posted: israelTime(p.timecreated), message: truncate(htmlToText(p.message), 6000), attachments: (p.attachments ?? []).map(attachmentEntry) })));
        }

        const forums = (await moodle.call<ForumInfo[]>("mod_forum_get_forums_by_courses", { courseids: [course_id] })).filter((f) => forum_id === undefined || f.id === forum_id);
        const perpage = limit ?? 10;
        type Disc = { discussion: number; name: string; message: string; userfullname?: string; created?: number; timemodified?: number; numreplies?: number; pinned?: boolean; attachments?: Attachment[] };
        const result = await inBatches(forums, 4, async (f) => {
          let discussions: Disc[];
          try {
            discussions = (await moodle.call<{ discussions: Disc[] }>("mod_forum_get_forum_discussions", { forumid: f.id, page: 0, perpage })).discussions;
          } catch {
            discussions = (await moodle.call<{ discussions: Disc[] }>("mod_forum_get_forum_discussions_paginated", { forumid: f.id, sortby: "timemodified", sortdirection: "DESC", page: 0, perpage })).discussions;
          }
          return compact({
            forum_id: f.id,
            forum: f.name,
            kind: f.type === "news" ? "announcements" : f.type,
            discussions: discussions.map((d) =>
              compact({ discussion_id: d.discussion, title: d.name, by: d.userfullname, posted: israelTime(d.created), last_activity: israelTime(d.timemodified), replies: d.numreplies, pinned: d.pinned || undefined, message: truncate(htmlToText(d.message), 1500), attachments: (d.attachments ?? []).map(attachmentEntry) }),
            ),
          });
        });
        return json(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "search_files",
    {
      title: "Search course material",
      description: "Finds lectures, exercises, files and activities by name across current courses (or one course). Matches section names, activity names and file names.",
      inputSchema: {
        query: z.string().min(1).describe("Words to look for, e.g. 'תרגיל 3' or 'lecture 5'."),
        course_id: z.number().int().optional().describe("Search only this course."),
      },
      annotations: READ_ONLY,
    },
    async ({ query, course_id }) => {
      try {
        const courses = course_id ? [{ id: course_id, fullname: String(course_id) } as Course] : await currentCourses(moodle, false);
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const matches = (s: string) => terms.every((t) => s.toLowerCase().includes(t));
        const hits: unknown[] = [];
        await inBatches(courses, 4, async (c) => {
          let sections: Section[];
          try {
            sections = await moodle.call<Section[]>("core_course_get_contents", { courseid: c.id });
          } catch {
            return;
          }
          for (const s of sections) {
            for (const mod of s.modules) {
              const files = (mod.contents ?? []).filter((f) => f.type === "file");
              const modText = `${s.name} ${mod.name}`;
              const fileHits = files.filter((f) => matches(`${modText} ${f.filename}`));
              if (fileHits.length || matches(modText)) {
                const links = (mod.contents ?? []).filter((f) => f.type === "url").map((f) => f.fileurl).filter(Boolean);
                hits.push(compact({ course: c.fullname, course_id: c.id, section: s.name, item: mod.name, type: mod.modname, page_url: mod.url, files: (fileHits.length ? fileHits : files).slice(0, 10).map(fileEntry), external_links: links }));
              }
            }
          }
        });
        return json({ query, results: hits.slice(0, 60), more: hits.length > 60 ? hits.length - 60 : undefined });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_grades",
    {
      title: "Grades",
      description: "The student's grade report for one course: each graded item with its grade, range, percentage and feedback.",
      inputSchema: { course_id: z.number().int().describe("Course id from list_courses.") },
      annotations: READ_ONLY,
    },
    async ({ course_id }) => {
      try {
        const { userid } = await moodle.siteInfo();
        const res = await moodle.call<{ usergrades: { gradeitems: { itemname?: string; itemtype: string; gradeformatted?: string; rangeformatted?: string; percentageformatted?: string; feedback?: string }[] }[] }>(
          "gradereport_user_get_grade_items",
          { courseid: course_id, userid },
        );
        const items = res.usergrades[0]?.gradeitems ?? [];
        return json(
          items.map((g) =>
            compact({ item: g.itemtype === "course" ? "Course total" : g.itemname, grade: g.gradeformatted && g.gradeformatted !== "-" ? g.gradeformatted : undefined, range: g.rangeformatted ? htmlToText(g.rangeformatted) : undefined, percent: g.percentageformatted && g.percentageformatted !== "-" ? g.percentageformatted : undefined, feedback: g.feedback ? truncate(htmlToText(g.feedback), 800) : undefined }),
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
