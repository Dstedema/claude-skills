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
 * the hooks use too). When Trilium doesn't answer, a tool says so; there is no
 * other vault to go to.
 *
 * Search, read, create and update; nothing here deletes. New notes go under
 * the note named by notes_dir (default "jarvis") at the root, made once
 * when it's missing. Before a note changes, Trilium saves a revision of it;
 * when that fails, nothing is changed. Which agents may create and update is
 * up to whoever runs Claude (JARVIS' tool profiles).
 *
 * Speaks just enough MCP (JSON-RPC 2.0, newline-delimited) for Claude Code:
 * initialize, tools/list, tools/call, ping.
 */

import readline from "node:readline";
import trilium from "../lib/trilium.cjs";

const SETTINGS = trilium.settings();
const TOKEN = SETTINGS.token;
const NOTES_DIR = SETTINGS.notesDir;
const { call: etapi, getJson } = trilium.etapi(SETTINGS);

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
      `it goes under the note "${NOTES_DIR}" at the root.`,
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
      "revision of the note as it was. Read the note first: the content you send replaces all of it.",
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

async function searchNotes({ query, limit }) {
  const q = String(query ?? "").trim();
  if (!q) throw new UserError("query is empty");
  const n = Math.min(50, Math.max(1, Math.round(Number(limit)) || 20));
  const { results = [] } = (await getJson(`/notes?${new URLSearchParams({ search: q, limit: String(n) })}`)) ?? {};
  if (!results.length) return `Niets gevonden voor: ${q}`;
  return `${results.length} notitie(s) voor "${q}":\n${results.map(line).join("\n")}`;
}

async function readNote({ noteId: raw }) {
  const nid = id(raw);
  const note = await getJson(`/notes/${nid}`);
  const head = `# ${note.title}\nnoteId: ${nid}, type: ${note.type}${note.dateModified ? `, gewijzigd ${String(note.dateModified).slice(0, 16)}` : ""}`;
  if (note.type === "image" || note.type === "file") return `${head}\n\n(${note.type}: de inhoud is geen tekst)`;
  const content = await etapi("GET", `/notes/${nid}/content`);
  // Writing a cut note back would delete the rest of it.
  const cut =
    content.length > MAX_CONTENT
      ? `${content.slice(0, MAX_CONTENT)}\n\n(afgekapt: de notitie heeft ${content.length} tekens. Werk hem niet bij met update_note: je zou de rest wissen.)`
      : content;
  return `${head}\n\n${cut}`;
}

let notesDirNote = null;

/**
 * The note new notes go under: NOTES_DIR at the root, made once when missing.
 * Trilium's search ignores "only under root" and compares titles without case,
 * so a note with that title deeper in the tree comes back too: only a direct
 * child of the root counts.
 */
function notesDir() {
  if (!notesDirNote) {
    const params = new URLSearchParams({ search: `note.title = "${NOTES_DIR}"`, limit: "50" });
    notesDirNote = getJson(`/notes?${params}`)
      .then(async (found) => {
        const hit = (found?.results ?? []).find(
          (n) => (n.parentNoteIds ?? []).includes("root") && String(n.title).trim().toLowerCase() === NOTES_DIR.toLowerCase(),
        );
        if (hit) return hit.noteId;
        const made = JSON.parse(await etapi("POST", "/create-note", { json: { parentNoteId: "root", title: NOTES_DIR, type: "text", content: "" } }));
        return made.note.noteId;
      })
      .catch((err) => {
        notesDirNote = null;
        throw err;
      });
  }
  return notesDirNote;
}

async function createNote({ title, content, parentNoteId }) {
  const t = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!t) throw new UserError("title is empty");
  if (typeof content !== "string") throw new UserError("content must be a string (HTML)");
  const create = async (parent) => {
    const made = JSON.parse(await etapi("POST", "/create-note", { json: { parentNoteId: parent, title: t, type: "text", content } }));
    return `Notitie gemaakt: ${made.note.noteId} — ${t} (onder ${parent})`;
  };
  if (parentNoteId) return create(id(parentNoteId, "parentNoteId"));
  try {
    return await create(await notesDir());
  } catch (err) {
    // The remembered notes-dir note may have been removed in Trilium since.
    if (err.status !== 400 && err.status !== 404) throw err;
    notesDirNote = null;
    return create(await notesDir());
  }
}

async function updateNote({ noteId: raw, content, title }) {
  const nid = id(raw);
  const t = title === undefined ? undefined : String(title).replace(/\s+/g, " ").trim().slice(0, 200);
  if (content === undefined && !t) throw new UserError("nothing to change: give content, title or both");
  if (content !== undefined && typeof content !== "string") throw new UserError("content must be a string (HTML)");
  try {
    await etapi("POST", `/notes/${nid}/revision`);
  } catch (err) {
    throw new Error(`Geen revisie kunnen bewaren, dus niets gewijzigd: ${err.message}`);
  }
  if (content !== undefined) await etapi("PUT", `/notes/${nid}/content`, { text: content });
  if (t) {
    try {
      await etapi("PATCH", `/notes/${nid}`, { json: { title: t } });
    } catch (err) {
      if (content === undefined) throw err;
      throw new Error(`De inhoud is vervangen (de vorige versie staat als revisie in Trilium), maar de titel wijzigen mislukte: ${err.message}`);
    }
  }
  return `Notitie ${nid} bijgewerkt (de vorige versie staat als revisie in Trilium).`;
}

const HANDLERS = { search_notes: searchNotes, read_note: readNote, create_note: createNote, update_note: updateNote };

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
          serverInfo: { name: "trilium", version: "0.1.0" },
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
          // No answer: there is no other vault to go to, so say just that.
          const text = err instanceof trilium.NoAnswer ? `Trilium antwoordt niet: ${err.message}.` : err.message;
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
