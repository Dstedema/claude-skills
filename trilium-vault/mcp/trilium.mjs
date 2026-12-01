#!/usr/bin/env node
/**
 * trilium — a tiny MCP server (stdio, no dependencies) for Dennis' second brain
 * in Trilium Notes, through Trilium's ETAPI. Part of the trilium-vault plugin.
 *
 * Settings come from the plugin's options (/config, or `claude plugin
 * configure`), passed in by .mcp.json as *_OPTION; where the address, token
 * or notes dir is unset, the environment counts (TRILIUM_URL,
 * TRILIUM_ETAPI_TOKEN, JARVIS_NOTES_DIR). Auth: an ETAPI token (Trilium →
 * Opties → ETAPI), sent as the Authorization header (../lib/trilium.cjs, which
 * the hooks use too).
 *
 * Search, read, create and update, and the open points (open_points,
 * add_open_point, close_open_point: ../lib/open-points.cjs); nothing here
 * deletes. Closing a point sets its labels, it stays in Trilium. New notes go under
 * the note named by notes_dir (default "jarvis") at the root, made once
 * when it's missing. Before a note changes, Trilium saves a revision of it;
 * when that fails, nothing is changed. Which agents may create and update is
 * up to whoever runs Claude (JARVIS' tool profiles).
 *
 * When Trilium doesn't answer there is no other vault to go to. A write then
 * waits in a queue on this machine (../lib/queue.cjs) and the tool says so; it
 * is written at the next call that reaches Trilium, or at the start of the
 * next session, before anything newer. A read says that Trilium doesn't answer.
 *
 * Speaks just enough MCP (JSON-RPC 2.0, newline-delimited) for Claude Code:
 * initialize, tools/list, tools/call, ping.
 */

import readline from "node:readline";
import points from "../lib/open-points.cjs";
import queueLib from "../lib/queue.cjs";
import trilium from "../lib/trilium.cjs";

const SETTINGS = trilium.settings();
const TOKEN = SETTINGS.token;
const NOTES_DIR = SETTINGS.notesDir;
const vault = trilium.vault(SETTINGS);
const { call: etapi, getJson } = vault;
const queue = queueLib.open();
/** The project, folder and session of the session this server belongs to. */
const PLACE = points.sessionPlace();

/** Trilium's note ids (EntityId): letters, digits and _. */
const NOTE_ID = /^[A-Za-z0-9_]{1,32}$/;
/** Enough for any real note; a huge one would only flood the agent. */
const MAX_CONTENT = 100_000;

const noteId = { type: "string", description: "The note's id, as search_notes gives it (e.g. abc123XYZ)" };

const TOOLS = [
  {
    name: "search_notes",
    description:
      "Search Dennis' second brain in Trilium Notes. The query is Trilium search: keywords for full text, " +
      '"exact phrase" in double quotes, #label for a label. Returns note ids and titles; read one with read_note.',
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Trilium search, e.g. printer 2e or #project" },
        limit: { type: "number", description: "At most this many results (default 20, max 50)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_note",
    description: "Read one note from Trilium: its title, type and content. Text notes are HTML.",
    inputSchema: { type: "object", properties: { noteId }, required: ["noteId"], additionalProperties: false },
  },
  {
    name: "create_note",
    description:
      `Add a text note to Trilium. Content is HTML (<p>, <h2>, <ul><li>, <a href>, <code>). Without parentNoteId ` +
      `it goes under the note "${NOTES_DIR}" at the root. When Trilium doesn't answer, the note waits in a queue and ` +
      `is written later; the answer says so and gives the id the note will have.`,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The note's title" },
        content: { type: "string", description: "The note's content, as HTML" },
        parentNoteId: { type: "string", description: "Put it under this note instead" },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "update_note",
    description:
      "Change a note in Trilium: replace its content (HTML for a text note), its title, or both. Trilium keeps a " +
      "revision of the note as it was. Read the note first: the content you send replaces all of it. When Trilium " +
      "doesn't answer, the change waits in a queue and is written later; the answer says so.",
    inputSchema: {
      type: "object",
      properties: {
        noteId,
        content: { type: "string", description: "The new content, as HTML: replaces all of it" },
        title: { type: "string", description: "A new title" },
      },
      required: ["noteId"],
      additionalProperties: false,
    },
  },
  {
    name: "open_points",
    description:
      "The open points in the vault: what Claude sessions left for later, one line each, per project. Without project: " +
      'the project this session works in; "*" for every project. Look here before you start on a project.',
    inputSchema: {
      type: "object",
      properties: { project: { type: "string", description: 'A project, e.g. Jarvis or BC-Extentie; "*" for all' } },
      additionalProperties: false,
    },
  },
  {
    name: "add_open_point",
    description:
      "Put something that is left for later on the list of open points: a deferred improvement, a check still to " +
      "do, a question for Dennis that needn't be answered now. Not what this session still does itself, and not what " +
      "is a Jira ticket already. One line, at most 140 characters. An open point with the same title in the project " +
      "is not added twice. When Trilium doesn't answer it waits in a queue and is written later.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The point in one line (at most 140 characters)" },
        detail: { type: "string", description: "What has to happen and why it was left, in plain text (optional)" },
        project: { type: "string", description: "Default: the project this session works in" },
        ticket: { type: "string", description: "A Jira ticket it belongs to, e.g. ITSD-5246 (optional)" },
        uitLog: { type: "string", description: "The noteId of the log note the point comes from (log round only)" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "close_open_point",
    description:
      'Close an open point: status "klaar" when it was done, "vervallen" when it no longer applies, with how in one ' +
      "line. The note stays in Trilium. When Trilium doesn't answer it waits in a queue and is written later.",
    inputSchema: {
      type: "object",
      properties: {
        noteId,
        status: { type: "string", enum: ["klaar", "vervallen"] },
        how: { type: "string", description: "One line: how it was solved, or why it lapsed" },
      },
      required: ["noteId", "status"],
      additionalProperties: false,
    },
  },
];

class UserError extends Error {}

function id(raw, what = "noteId") {
  const v = String(raw ?? "").trim();
  if (!NOTE_ID.test(v)) throw new UserError(`Not a Trilium ${what}: ${raw}`);
  return v;
}

function line(n) {
  const type = n.type && n.type !== "text" ? ` (${n.type})` : "";
  const when = n.dateModified ? `, gewijzigd ${String(n.dateModified).slice(0, 16)}` : "";
  return `- ${n.noteId} — ${n.title}${type}${when}`;
}

// ── the queue, in words ──────────────────────────────────────────────────

const jobs = (n) => `${n} ${n === 1 ? "opdracht" : "opdrachten"}`;

/** What happened to waiting jobs during this call, for under the answer. */
function queueNews(flushed) {
  if (!flushed) return "";
  const lines = [];
  if (flushed.written) lines.push(`Uit de wachtrij naar Trilium geschreven: ${jobs(flushed.written)}.`);
  for (const r of flushed.refused) {
    lines.push(
      r.unreadable
        ? `Een onleesbaar bestand uit de wachtrij is apart gezet: ${r.file}; zeg dit tegen Dennis.`
        : `Door Trilium geweigerd en apart gezet: "${r.entry.title || r.entry.noteId}" (${r.reason}). Het staat in ${r.file}; zeg dit tegen Dennis.`,
    );
  }
  return lines.join("\n");
}

const withNews = (text, flushed) => [text, queueNews(flushed)].filter(Boolean).join("\n\n");

/** The answer to a write that waits. */
function waitingText(r) {
  const count = `Staat in de wachtrij (${r.waiting} wachtend)`;
  if (r.busy) return `Een andere sessie schrijft de wachtrij nu weg. ${count} en wordt daarna geschreven.`;
  if (!r.why) return `De wachtrij wordt nog weggeschreven. ${count} en wordt daarna geschreven.`;
  const token = /token/.test(r.why) ? " Zeg tegen Dennis dat het ETAPI-token niet klopt." : "";
  return `Trilium antwoordt niet: ${r.why}. ${count} en wordt geschreven zodra Trilium weer antwoordt.${token}`;
}

/** Before a read: what waits goes first, so the read sees it. */
async function beforeRead() {
  const flushed = await queueLib.drain(queue, vault);
  // Trilium didn't answer the queue; it won't answer the read either.
  if (flushed?.why) throw new trilium.NoAnswer(flushed.why);
  return flushed;
}

// ── the tools ────────────────────────────────────────────────────────────

async function searchNotes({ query, limit }) {
  const q = String(query ?? "").trim();
  if (!q) throw new UserError("query is empty");
  const n = Math.min(50, Math.max(1, Math.round(Number(limit)) || 20));
  const flushed = await beforeRead();
  const { results = [] } = (await getJson(`/notes?${new URLSearchParams({ search: q, limit: String(n) })}`)) ?? {};
  const text = results.length ? `${results.length} notitie(s) voor "${q}":\n${results.map(line).join("\n")}` : `Niets gevonden voor: ${q}`;
  return withNews(text, flushed);
}

async function readNote({ noteId: raw }) {
  const nid = id(raw);
  const flushed = await beforeRead();
  const note = await getJson(`/notes/${nid}`);
  const head = `# ${note.title}\nnoteId: ${nid}, type: ${note.type}${note.dateModified ? `, gewijzigd ${String(note.dateModified).slice(0, 16)}` : ""}`;
  if (note.type === "image" || note.type === "file") return withNews(`${head}\n\n(${note.type}: de inhoud is geen tekst)`, flushed);
  const content = await etapi("GET", `/notes/${nid}/content`);
  // Writing a cut note back would delete the rest of it.
  const cut =
    content.length > MAX_CONTENT
      ? `${content.slice(0, MAX_CONTENT)}\n\n(afgekapt: de notitie heeft ${content.length} tekens. Werk hem niet bij met update_note: je zou de rest wissen.)`
      : content;
  return withNews(`${head}\n\n${cut}`, flushed);
}

async function createNote({ title, content, parentNoteId }) {
  const t = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!t) throw new UserError("title is empty");
  if (typeof content !== "string") throw new UserError("content must be a string (HTML)");
  // The id is chosen here, so the note can be told apart from a second one
  // whatever happens to the request. Without a parent: under the notes-dir
  // note, looked up when the note is written.
  const job = {
    v: 1,
    op: "create",
    noteId: queueLib.newNoteId(),
    parentNoteId: parentNoteId ? id(parentNoteId, "parentNoteId") : null,
    title: t,
    content,
    at: new Date().toISOString(),
    tried: 0,
  };
  const r = await queueLib.submit(queue, vault, job);
  if (r.state === "refused") throw refusal(r, `de nieuwe notitie "${t}"`);
  if (r.state === "written") {
    const nid = r.result.noteId || job.noteId;
    return withNews(`Notitie gemaakt: ${nid} — ${t}${r.result.parent ? ` (onder ${r.result.parent})` : ""}`, r.flushed);
  }
  return withNews(
    `${waitingText(r)} De notitie heeft al id ${job.noteId}: daarmee kun je haar nu al bijwerken; lezen kan pas als ze geschreven is.`,
    r.flushed,
  );
}

async function updateNote({ noteId: raw, content, title }) {
  const nid = id(raw);
  const t = title === undefined ? undefined : String(title).replace(/\s+/g, " ").trim().slice(0, 200);
  if (content === undefined && !t) throw new UserError("nothing to change: give content, title or both");
  if (content !== undefined && typeof content !== "string") throw new UserError("content must be a string (HTML)");
  const job = { v: 1, op: "update", noteId: nid, at: new Date().toISOString(), tried: 0 };
  if (content !== undefined) job.content = content;
  if (t) job.title = t;
  const r = await queueLib.submit(queue, vault, job);
  if (r.state === "refused") throw refusal(r, `de notitie ${nid}`);
  if (r.state === "written") {
    const text = r.merged
      ? `Notitie ${nid} stond nog in de wachtrij; ze is nu met deze wijziging naar Trilium geschreven.`
      : `Notitie ${nid} bijgewerkt (de vorige versie staat als revisie in Trilium).`;
    return withNews(text, r.flushed);
  }
  const joined = r.merged ? ` De wijziging is bij de wachtende nieuwe notitie ${nid} gezet.` : "";
  return withNews(`${waitingText(r)}${joined}`, r.flushed);
}

/** Trilium said no. When the job had waited before, it was set aside and r.file says where. */
function refusal(r, what) {
  // The refused job is in the news too when it was set aside; once is enough.
  const others = { ...r.flushed, refused: r.flushed.refused.filter((x) => x.file !== r.file) };
  const aside = r.file ? ` Door Trilium geweigerd en apart gezet: ${what} staat in ${r.file}; zeg dit tegen Dennis.` : "";
  return new Error(withNews(`${r.error.message}.${aside}`, others));
}

// ── open points (../lib/open-points.cjs) ──────────────────────────────────

/** "2026-11-25 10:00:00.000Z" → "25-11". */
const dayMonth = (s) => {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(String(s || ""));
  return m ? `${m[2]}-${m[1]}` : "";
};

function pointLine(n) {
  const l = points.labelsOf(n);
  const extra = [l.ticket, dayMonth(n.utcDateCreated || n.dateCreated) && `sinds ${dayMonth(n.utcDateCreated || n.dateCreated)}`].filter(Boolean).join(", ");
  return `- ${n.noteId} — ${n.title}${extra ? ` (${extra})` : ""}`;
}

async function openPointsTool({ project }) {
  const all = String(project ?? "").trim() === "*";
  const which = all ? "" : points.cleanProject(project) || PLACE.project;
  const flushed = await beforeRead();
  const found = await points.openPoints(vault, which);
  if (!found.length) return withNews(all ? "Geen open punten." : `Geen open punten in ${which}.`, flushed);
  if (!all) return withNews(`${found.length} open ${found.length === 1 ? "punt" : "punten"} in ${which}:\n${found.map(pointLine).join("\n")}`, flushed);
  const by = new Map();
  for (const n of found) {
    const p = points.labelsOf(n).project || "(geen project)";
    if (!by.has(p)) by.set(p, []);
    by.get(p).push(n);
  }
  const parts = [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([p, ns]) => `${p} (${ns.length}):\n${ns.map(pointLine).join("\n")}`);
  return withNews(`${found.length} open ${found.length === 1 ? "punt" : "punten"}:\n\n${parts.join("\n\n")}`, flushed);
}

async function addOpenPoint({ title, detail, project, ticket, uitLog }) {
  const t = points.cleanTitle(title);
  if (!t) throw new UserError("title is empty");
  const p = points.cleanProject(project) || PLACE.project;
  const key = ticket === undefined || ticket === "" ? "" : points.ticketKey(ticket);
  if (ticket && !key) throw new UserError(`Not a Jira ticket: ${ticket}`);
  const from = uitLog === undefined || uitLog === "" ? "" : id(uitLog, "uitLog");

  // The same one may wait already, from a moment Trilium didn't answer.
  const same = points.sameKey(t);
  const queued = queue.findWaiting((e) => e.op === "create" && e.into === "openPunten" && e.project.toLowerCase() === p.toLowerCase() && points.sameKey(e.title) === same);
  if (queued) return `Dit punt staat al in de wachtrij (id ${queued.entry.noteId}) en wordt geschreven zodra Trilium weer antwoordt. Er is niets toegevoegd.`;

  const labels = [
    { name: "openPunt", value: "" },
    { name: "project", value: p },
    { name: "status", value: "open" },
  ];
  if (key) labels.push({ name: "ticket", value: key });
  if (PLACE.folder) labels.push({ name: "map", value: PLACE.folder });
  if (PLACE.session) labels.push({ name: "sessie", value: PLACE.session });
  if (from) labels.push({ name: "uitLog", value: from });
  const job = {
    v: 1,
    op: "create",
    noteId: queueLib.newNoteId(),
    parentNoteId: null,
    into: "openPunten",
    project: p,
    title: t,
    content: points.textToHtml(detail),
    labels,
    at: new Date().toISOString(),
    tried: 0,
  };
  const r = await queueLib.submit(queue, vault, job);
  if (r.state === "refused") throw refusal(r, `het open punt "${t}"`);
  if (r.state === "written") {
    const text = r.result.existed
      ? `Dit punt stond er al in ${p}: ${r.result.noteId} — ${r.result.title}. Er is niets toegevoegd.`
      : `Open punt toegevoegd in ${p}: ${r.result.noteId || job.noteId} — ${t}`;
    return withNews(text, r.flushed);
  }
  return withNews(`${waitingText(r)} Het punt heeft al id ${job.noteId}: daarmee kun je het nu al afsluiten.`, r.flushed);
}

async function closeOpenPoint({ noteId: raw, status, how }) {
  const nid = id(raw);
  if (status !== "klaar" && status !== "vervallen") throw new UserError('status must be "klaar" or "vervallen"');
  const line = String(how ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const labels = [
    { name: "status", value: status },
    { name: "afgesloten", value: points.today() },
  ];
  if (line) labels.push({ name: "hoe", value: line });
  const job = { v: 1, op: "labels", noteId: nid, mustHave: "openPunt", labels, at: new Date().toISOString(), tried: 0 };
  const r = await queueLib.submit(queue, vault, job);
  if (r.state === "refused") throw refusal(r, `het afsluiten van ${nid}`);
  if (r.state === "written") {
    const text = r.merged
      ? `Open punt ${nid} stond nog in de wachtrij; het is nu afgesloten (${status}) naar Trilium geschreven.`
      : `Open punt ${nid}${r.result.title ? ` — ${r.result.title}` : ""} is afgesloten: ${status} (${points.today()}).`;
    return withNews(text, r.flushed);
  }
  const joined = r.merged ? " Het punt wacht zelf ook nog; het wordt meteen afgesloten geschreven." : "";
  return withNews(`${waitingText(r)}${joined}`, r.flushed);
}

const HANDLERS = {
  search_notes: searchNotes,
  read_note: readNote,
  create_note: createNote,
  update_note: updateNote,
  open_points: openPointsTool,
  add_open_point: addOpenPoint,
  close_open_point: closeOpenPoint,
};

// ── JSON-RPC over stdio ──────────────────────────────────────────────────

function reply(rid, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rid, result }) + "\n");
}
function fail(rid, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rid, error: { code, message } }) + "\n");
}

readline.createInterface({ input: process.stdin }).on("line", async (input) => {
  let msg;
  try {
    msg = JSON.parse(input);
  } catch {
    return;
  }
  const { id: rid, method, params } = msg;
  if (rid === undefined) return; // notifications (e.g. notifications/initialized)

  try {
    switch (method) {
      case "initialize":
        reply(rid, {
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "trilium", version: "0.3.0" },
        });
        return;
      case "ping":
        reply(rid, {});
        return;
      case "tools/list":
        reply(rid, { tools: TOOLS });
        return;
      case "tools/call": {
        const handler = HANDLERS[params?.name];
        if (!handler) {
          fail(rid, -32602, `Unknown tool: ${params?.name}`);
          return;
        }
        if (!TOKEN) {
          const text =
            "Trilium is niet ingesteld: zet het ETAPI-token in de plugin trilium-vault (/config, Trilium ETAPI-token) " +
            "of in JARVIS → Instellingen → Vault. Maak het in Trilium onder Opties → ETAPI.";
          reply(rid, { content: [{ type: "text", text }], isError: true });
          return;
        }
        try {
          const text = await handler(params?.arguments ?? {});
          reply(rid, { content: [{ type: "text", text }] });
        } catch (err) {
          // Only a read ends here without an answer from Trilium: a write waits in the queue.
          const waiting = queue.count();
          const text =
            err instanceof trilium.NoAnswer
              ? `Trilium antwoordt niet: ${err.message}. Lezen kan nu niet. Schrijven wel: dat gaat de wachtrij in` +
                `${waiting ? ` (${waiting} wachtend)` : ""} en wordt geschreven zodra Trilium weer antwoordt.`
              : err.message;
          reply(rid, { content: [{ type: "text", text: `trilium: ${text}` }], isError: true });
        }
        return;
      }
      default:
        fail(rid, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    fail(rid, -32603, err instanceof Error ? err.message : String(err));
  }
});
