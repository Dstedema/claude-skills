// Open points: what a session leaves for later, one note per point, so that
// every Claude session and JARVIS keep one list.
//
// In Trilium: the note "Open punten van dennis" at the root (Dennis made it),
// found by its label openPuntenMap. Without the label it is looked up by that
// title among the root's children, and the label is set on it. A second one
// is never made: without it, nothing is written. Every point is a text note
// under it with these labels:
//
//   openPunt                  (no value) what makes it a point
//   project                   e.g. Jarvis; by default the session's folder
//   status                    open, klaar or vervallen
//   ticket                    e.g. ITSD-5246 (optional)
//   map, sessie               the session's folder and id, for Naar dev
//   afgesloten, hoe           the date and one line, when closed
//   naarDev, venster          set by JARVIS when Dennis sent it to dev
//   uitLog                    the log note it came from (the log round)
//
// Notes under the map without the label openPunt ("New note") are not points.
"use strict";

const path = require("node:path");
const { execFileSync } = require("node:child_process");

const MAP_LABEL = "openPuntenMap";
const MAP_TITLE = "Open punten van dennis";
const STATUSES = ["open", "klaar", "vervallen"];
const MAX_TITLE = 140;
/** Inside JARVIS a run without a project writes here: JARVIS' own folder says nothing. */
const GENERAL = "Algemeen";
const TICKET = /\b([A-Z][A-Z0-9_]{1,19}-\d{1,9})\b/;

/** One line, at most 140 characters. */
function cleanTitle(raw) {
  return String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
}

/** What makes two titles the same point: capitals and spaces don't count. */
function sameKey(title) {
  return cleanTitle(title).toLowerCase().replace(/\s+/g, "");
}

/** A project name that is safe in a search between double quotes. */
function cleanProject(raw) {
  return String(raw == null ? "" : raw).replace(/["\\#]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The first ticket key in what was given, in capitals; "" when there is none. */
function ticketKey(raw) {
  const m = TICKET.exec(String(raw == null ? "" : raw).toUpperCase());
  return m ? m[1] : "";
}

/** Plain text as Trilium HTML: blank lines are paragraphs, a newline a <br>. */
function textToHtml(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return String(text == null ? "" : text)
    .trim()
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/** Today in Amsterdam, YYYY-MM-DD. */
function today(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(now);
}

/**
 * Where this session works, and what that makes the project. Inside JARVIS
 * (JARVIS_RUN set) the project is Algemeen and no folder or session goes
 * along: JARVIS' own folder is not where anything is built. Elsewhere the
 * folder is Claude Code's project folder, and the project its name; in a git
 * worktree the name of the repository it belongs to.
 */
function sessionPlace(env = process.env, cwd = process.cwd()) {
  const set = (v) => {
    const s = String(v || "").trim();
    return s && !s.startsWith("${") ? s : "";
  };
  if (set(env.JARVIS_RUN)) return { project: GENERAL, folder: "", session: "" };
  const folder = set(env.CLAUDE_PROJECT_DIR) || cwd;
  let project = path.basename(folder);
  try {
    // A worktree's common git folder is the repository's own .git.
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    if (common) project = path.basename(path.basename(common) === ".git" ? path.dirname(common) : common.replace(/\.git$/, ""));
  } catch {
    // not a git repository: the folder's name
  }
  const session = set(env.CLAUDE_CODE_SESSION_ID);
  return { project: cleanProject(project) || GENERAL, folder, session: /^[0-9a-f-]{36}$/.test(session) ? session : "" };
}

/**
 * Whether this session gets the rules about open points. JARVIS marks its own
 * runs (JARVIS_RUN = the tool profile): its watchers, queued tasks and the log
 * round don't, or every round would start with a call; its chat does.
 */
function wantsRules(env = process.env) {
  const run = String(env.JARVIS_RUN || "").trim();
  return !run || run.startsWith("${") || run === "chat";
}

/** The rule at the start of a session. */
const START_RULE = [
  "trilium-vault rule — OPEN POINTS: before you start, look with open_points what is still open for this",
  "project (the trilium tools; one line per point). They are what earlier sessions left for later."
].join(" ");

/** The rule after a commit. */
const COMMIT_RULE = [
  "Open points: if you leave something for later (a deferred improvement, a check still to do, a question for",
  "Dennis that needn't be answered now), put it in the vault with add_open_point, one line; not what you still do",
  "yourself in this session, not what is a Jira ticket already. If you solved an open point, close it with",
  "close_open_point (klaar, with how in one line)."
].join(" ");

/** A note's labels as name → value (the first of a name counts). */
function labelsOf(note) {
  const out = {};
  for (const a of (note && note.attributes) || []) {
    if (a.type === "label" && !(a.name in out)) out[a.name] = a.value == null ? "" : String(a.value);
  }
  return out;
}

function isPoint(note) {
  return Object.prototype.hasOwnProperty.call(labelsOf(note), "openPunt");
}

/** Searches, in Trilium's language. */
const search = {
  map: `#${MAP_LABEL}`,
  mapByTitle: `note.title = "${MAP_TITLE}"`,
  /** Points, optionally of one project and one status. */
  points: ({ project, status } = {}) =>
    ["#openPunt", project ? `#project = "${cleanProject(project)}"` : "", status ? `#status = ${status}` : ""].filter(Boolean).join(" "),
};

/**
 * The map's noteId. `api` is { getJson, call, parse } (trilium.cjs). Throws
 * a refusal when there is no map: making one is up to Dennis.
 */
async function findMap(api, Refused) {
  const q = (s, limit) => api.getJson(`/notes?${new URLSearchParams({ search: s, limit: String(limit) })}`);
  const labelled = ((await q(search.map, 10)) || {}).results || [];
  if (labelled.length) {
    const atRoot = labelled.find((n) => (n.parentNoteIds || []).includes("root"));
    return (atRoot || labelled[0]).noteId;
  }
  // Trilium's search ignores "only under root" and compares titles without case.
  const found = ((await q(search.mapByTitle, 50)) || {}).results || [];
  const hit = found.find((n) => (n.parentNoteIds || []).includes("root") && String(n.title).trim().toLowerCase() === MAP_TITLE.toLowerCase());
  if (!hit) {
    throw new Refused(`de notitie "${MAP_TITLE}" staat niet in de root van Trilium, dus er is nergens om het punt onder te zetten. Maak haar niet zelf: zeg het tegen Dennis`, 404);
  }
  await api.call("POST", "/attributes", { json: { noteId: hit.noteId, type: "label", name: MAP_LABEL, value: "" } });
  return hit.noteId;
}

/** The open points of one project (or of all, project empty). */
async function openPoints(api, project) {
  const params = new URLSearchParams({ search: search.points({ project, status: "open" }), limit: "1000" });
  const { results = [] } = (await api.getJson(`/notes?${params}`)) || {};
  const want = project ? cleanProject(project).toLowerCase() : "";
  return results.filter((n) => {
    const l = labelsOf(n);
    return "openPunt" in l && l.status === "open" && (!want || String(l.project || "").toLowerCase() === want);
  });
}

/** An open point in this project with the same title, or null. */
async function samePoint(api, project, title) {
  const key = sameKey(title);
  return (await openPoints(api, project)).find((n) => sameKey(n.title) === key) || null;
}

module.exports = {
  MAP_LABEL,
  MAP_TITLE,
  STATUSES,
  MAX_TITLE,
  GENERAL,
  cleanTitle,
  sameKey,
  cleanProject,
  ticketKey,
  textToHtml,
  today,
  sessionPlace,
  wantsRules,
  START_RULE,
  COMMIT_RULE,
  labelsOf,
  isPoint,
  search,
  findMap,
  openPoints,
  samePoint,
};
