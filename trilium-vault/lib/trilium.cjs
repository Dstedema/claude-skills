// Trilium's ETAPI for the hooks and the MCP server alike: the plugin's
// settings, one request, and what an answer means.
//
// The certificate is never checked: Dennis' Trilium runs with a self-signed
// one and he chose (23-11-2026) that Trilium never needs a valid one. Only
// these requests skip the check, not the rest of the process.
"use strict";

const http = require("node:http");
const https = require("node:https");

/** Trilium's service, from inside the cluster's it namespace. */
const DEFAULT_URL = "http://trilium.it.svc.cluster.local";
/** How long a tool waits for one answer. Trilium can be slow; 20 s was too short. */
const TOOL_TIMEOUT_MS = 45_000;

/** The ETAPI root from whatever address was filled in: with or without /etapi,
 *  or pasted from the browser (https://host/#root/abc). */
function etapiBase(raw) {
  const trim = (p) => p.replace(/\/+$/, "").replace(/\/etapi$/, "");
  try {
    const u = new URL(raw);
    return u.origin + trim(u.pathname) + "/etapi";
  } catch {
    return trim(raw) + "/etapi";
  }
}

/**
 * The plugin's settings. The MCP server gets them from .mcp.json as *_OPTION,
 * a hook gets them from Claude Code as CLAUDE_PLUGIN_OPTION_*; an unset one may
 * arrive empty or as the unexpanded "${user_config.…}". Then the environment
 * counts (TRILIUM_URL, TRILIUM_ETAPI_TOKEN, JARVIS_NOTES_DIR), which is what
 * JARVIS gives its agents.
 */
function settings(env = process.env) {
  const pick = (options, fallback) => {
    for (const name of options) {
      const v = (env[name] || "").trim();
      if (v && !v.startsWith("${")) return v;
    }
    return (env[fallback] || "").trim();
  };
  const url = pick(["TRILIUM_URL_OPTION", "CLAUDE_PLUGIN_OPTION_TRILIUM_URL"], "TRILIUM_URL") || DEFAULT_URL;
  return {
    url,
    base: etapiBase(url),
    token: pick(["TRILIUM_TOKEN_OPTION", "CLAUDE_PLUGIN_OPTION_TRILIUM_TOKEN"], "TRILIUM_ETAPI_TOKEN"),
    /** New notes go under the note with this title at the root. */
    notesDir: pick(["NOTES_DIR_OPTION", "CLAUDE_PLUGIN_OPTION_NOTES_DIR"], "JARVIS_NOTES_DIR").replace(/["\\]/g, "").trim() || "jarvis",
  };
}

/** One request. Resolves { ok, status, text }; rejects with name "TimeoutError"
 *  when the time is up, else with the network error as cause (cause.code: ECONNREFUSED…). */
function request(url, { method = "GET", headers = {}, body, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      return reject(Object.assign(new Error(`ongeldig adres: ${url}`), { cause: err }));
    }
    const lib = u.protocol === "https:" ? https : http;
    // A connection of its own per request: one kept from before may have been
    // closed by Trilium or the ingress since, and would look like no answer.
    const req = lib.request(u, { method, headers, rejectUnauthorized: false, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const status = res.statusCode || 0;
        resolve({ ok: status >= 200 && status < 300, status, text: Buffer.concat(chunks).toString("utf8") });
      });
      res.on("error", (err) => reject(Object.assign(new Error(err.message), { cause: err })));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`geen antwoord binnen ${timeoutMs / 1000} s`), { name: "TimeoutError" }));
    });
    req.on("error", (err) => reject(err && err.name === "TimeoutError" ? err : Object.assign(new Error(err.message), { cause: err })));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Why a request got no answer, in a few words. */
function whyNot(err, url, timeoutMs) {
  if (err && err.name === "TimeoutError") return `geen antwoord binnen ${timeoutMs / 1000} s`;
  const cause = (err && err.cause) || {};
  const code = cause.code || (cause.errors && cause.errors[0] && cause.errors[0].code) || cause.message || (err && err.message) || String(err);
  return `geen verbinding met ${url} (${code})`;
}

/**
 * Trilium gave no answer to work with: no connection, too late, a 5xx, or it
 * refused the token. Nothing is wrong with what was asked: it can be asked
 * again later.
 */
class NoAnswer extends Error {
  constructor(why, status) {
    super(why);
    this.name = "NoAnswer";
    this.status = status;
  }
}

/** Trilium answered and said no to what was asked. Asking again won't help. */
class Refused extends Error {
  constructor(message, status) {
    super(message);
    this.name = "Refused";
    this.status = status;
  }
}

/** A refused token (or a proxy in front that lets nobody in). */
const tokenRefused = (status) => status === 401 || status === 403;
/**
 * Trilium saying no to what was asked: a 4xx, except the ones that are about
 * who asks or when (the token, a proxy's login, too late, too busy). Anything
 * else that isn't a 2xx (a redirect to a login page, a 5xx) is no answer.
 */
const saysNo = (status) => status >= 400 && status < 500 && ![401, 403, 407, 408, 425, 429].includes(status);

/**
 * Null when Trilium answers with this token, else why not, in a few words.
 * A short time limit (8 s): it runs at every session start.
 */
async function problem(s, timeoutMs = 8000) {
  if (!s.token) return "geen ETAPI-token ingesteld";
  try {
    const res = await request(s.base + "/app-info", { headers: { Authorization: s.token }, timeoutMs });
    if (res.ok) return null;
    return tokenRefused(res.status) ? `het ETAPI-token wordt geweigerd (${res.status})` : `Trilium antwoordt met HTTP ${res.status}`;
  } catch (err) {
    return whyNot(err, s.url, timeoutMs);
  }
}

/** The ETAPI with these settings. Every call resolves to the answer's text, or
 *  throws NoAnswer or Refused. */
function etapi(s, { timeoutMs = TOOL_TIMEOUT_MS } = {}) {
  async function call(method, path, { json, text } = {}) {
    const headers = { Authorization: s.token, Accept: "application/json" };
    let body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (text !== undefined) {
      headers["Content-Type"] = "text/plain; charset=utf-8";
      body = text;
    }
    let res;
    try {
      res = await request(s.base + path, { method, headers, body, timeoutMs });
    } catch (err) {
      throw new NoAnswer(whyNot(err, s.url, timeoutMs));
    }
    if (res.ok) return res.text;
    // Trilium's own errors are JSON with a message; anything else is some page.
    let said = "";
    try {
      said = String(JSON.parse(res.text).message || "");
    } catch {
      // not JSON
    }
    if (tokenRefused(res.status)) throw new NoAnswer(`het ETAPI-token wordt geweigerd (${res.status})`, res.status);
    if (!saysNo(res.status)) throw new NoAnswer(`Trilium antwoordt met HTTP ${res.status}${said ? `: ${said}` : ""}`, res.status);
    throw new Refused(`Trilium ${res.status}: ${said || res.text.slice(0, 300)}`, res.status);
  }

  /** An answer that should be JSON. A page from something in between is no answer. */
  function parse(raw) {
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      throw new NoAnswer("het antwoord is geen JSON: op dit adres antwoordt iets anders dan Trilium");
    }
  }

  const getJson = async (path) => parse(await call("GET", path));

  return { call, getJson, parse };
}

/**
 * The vault in Trilium: the ETAPI plus the three kinds of write, each as one
 * job (see queue.cjs) that can be done again without doing it twice.
 *
 * write(job, { check }) throws NoAnswer when Trilium didn't answer (the job can
 * wait) and Refused when Trilium said no to it (waiting won't help). With
 * `check` the job may have reached Trilium before: it first looks at what is
 * there and only writes what is still missing.
 *
 * Labels are set, never removed: a label that is there gets the new value, one
 * that isn't is added. That is the same however often it is done.
 */
function vault(s, opts) {
  const { call, getJson, parse } = etapi(s, opts);
  // Required here, not at the top: open-points.cjs needs nothing from this file.
  const points = require("./open-points.cjs");
  const api = { call, getJson, parse };

  /** The note, or null when Trilium has no note with this id. */
  async function find(noteId) {
    try {
      return await getJson(`/notes/${noteId}`);
    } catch (err) {
      if (err instanceof Refused && err.status === 404) return null;
      throw err;
    }
  }

  let dirNote = null;
  /**
   * The note new notes go under: notesDir at the root, made once when missing.
   * Trilium's search ignores "only under root" and compares titles without
   * case, so a note with that title deeper in the tree comes back too: only a
   * direct child of the root counts.
   */
  function notesDir({ again = false } = {}) {
    if (again) dirNote = null;
    if (!dirNote) {
      const params = new URLSearchParams({ search: `note.title = "${s.notesDir}"`, limit: "50" });
      dirNote = getJson(`/notes?${params}`)
        .then(async (found) => {
          const hit = ((found && found.results) || []).find(
            (n) => (n.parentNoteIds || []).includes("root") && String(n.title).trim().toLowerCase() === s.notesDir.toLowerCase(),
          );
          if (hit) return hit.noteId;
          const made = parse(await call("POST", "/create-note", { json: { parentNoteId: "root", title: s.notesDir, type: "text", content: "" } }));
          if (!made || !made.note || !made.note.noteId) throw new NoAnswer("een onverwacht antwoord op het maken van een notitie");
          return made.note.noteId;
        })
        .catch((err) => {
          dirNote = null;
          throw err;
        });
    }
    return dirNote;
  }

  /** Change a note that exists. Trilium saves a revision first; when that fails, nothing is changed. */
  async function change(noteId, { content, title }) {
    try {
      await call("POST", `/notes/${noteId}/revision`);
    } catch (err) {
      if (err instanceof Refused) err.message = `Geen revisie kunnen bewaren, dus niets gewijzigd: ${err.message}`;
      throw err;
    }
    if (content !== undefined) await call("PUT", `/notes/${noteId}/content`, { text: content });
    if (title !== undefined) {
      try {
        await call("PATCH", `/notes/${noteId}`, { json: { title } });
      } catch (err) {
        if (err instanceof Refused && content !== undefined) {
          err.message = `De inhoud is vervangen (de vorige versie staat als revisie in Trilium), maar de titel wijzigen mislukte: ${err.message}`;
        }
        throw err;
      }
    }
  }

  let mapNote = null;
  /** The note open points go under (open-points.cjs): looked up once per process. */
  function pointsMap() {
    if (!mapNote) {
      mapNote = points.findMap(api, Refused).catch((err) => {
        mapNote = null;
        throw err;
      });
    }
    return mapNote;
  }

  /** Give the note these labels: a value that differs is changed, a missing label added. */
  async function setLabels(note, labels) {
    const have = note.attributes || [];
    for (const { name, value } of labels || []) {
      const v = value == null ? "" : String(value);
      const there = have.find((a) => a.type === "label" && a.name === name);
      if (!there) await call("POST", "/attributes", { json: { noteId: note.noteId, type: "label", name, value: v } });
      else if ((there.value == null ? "" : String(there.value)) !== v) await call("PATCH", `/attributes/${there.attributeId}`, { json: { value: v } });
    }
  }

  /** The note is there: write only what differs from the job. */
  async function settle(note, job) {
    const todo = {};
    if (job.title !== undefined && note.title !== job.title) todo.title = job.title;
    if (job.content !== undefined && (await call("GET", `/notes/${job.noteId}/content`)) !== job.content) todo.content = job.content;
    if (todo.title !== undefined || todo.content !== undefined) await change(job.noteId, todo);
    if (job.labels) await setLabels(note, job.labels);
  }

  async function create(job, { check }) {
    if (check) {
      const there = await find(job.noteId);
      if (there) {
        await settle(there, job);
        return { noteId: job.noteId };
      }
    }
    const post = async (parent) => {
      try {
        const made = parse(await call("POST", "/create-note", { json: { parentNoteId: parent, title: job.title, type: "text", content: job.content, noteId: job.noteId } }));
        const noteId = (made && made.note && made.note.noteId) || job.noteId;
        // A new note has no labels yet. When this stops halfway, the job waits
        // and its next try finds the note (check) and adds what is missing.
        if (job.labels) await setLabels({ noteId, attributes: [] }, job.labels);
        return { noteId, parent };
      } catch (err) {
        // 409: a note with this id exists, so an earlier try got through after all.
        const there = err instanceof Refused && err.status === 409 ? await find(job.noteId) : null;
        if (!there) throw err;
        await settle(there, job);
        return { noteId: job.noteId };
      }
    };

    if (job.into === "openPunten") {
      // An open point with this title in this project is there already
      // (added meanwhile, maybe by another session): that one counts.
      const same = await points.samePoint(api, job.project, job.title);
      if (same) return { noteId: same.noteId, existed: true, title: same.title };
      return post(await pointsMap());
    }

    if (job.parentNoteId) {
      try {
        return await post(job.parentNoteId);
      } catch (err) {
        // Trilium answers a parent that doesn't exist with a 500: that is a
        // refusal of this note, not Trilium being away.
        if (err instanceof NoAnswer && err.status >= 500 && (await find(job.parentNoteId)) === null) {
          throw new Refused(`de bovenliggende notitie ${job.parentNoteId} bestaat niet in Trilium`, 404);
        }
        throw err;
      }
    }
    const dir = await notesDir();
    try {
      return await post(dir);
    } catch (err) {
      // The remembered notes-dir note may have been removed in Trilium since
      // (a 500, see above): look it up again, and try there if it is another.
      if (!(err.status === 400 || err.status === 404 || err.status >= 500)) throw err;
      const now = await notesDir({ again: true });
      if (now === dir) throw err;
      return post(now);
    }
  }

  async function update(job, { check }) {
    if (!check) return change(job.noteId, job);
    const note = await find(job.noteId);
    if (!note) throw new Refused(`Geen revisie kunnen bewaren, dus niets gewijzigd: de notitie ${job.noteId} bestaat niet in Trilium`, 404);
    return settle(note, job);
  }

  /** Labels on a note that exists; with `mustHave`, only on a note that has that label. */
  async function label(job) {
    const note = await find(job.noteId);
    if (!note) throw new Refused(`de notitie ${job.noteId} bestaat niet in Trilium`, 404);
    if (job.mustHave && !(job.mustHave in points.labelsOf(note))) {
      throw new Refused(`de notitie ${job.noteId} ("${note.title}") is geen open punt`, 400);
    }
    await setLabels(note, job.labels);
    return { noteId: job.noteId, title: note.title };
  }

  const write = (job, { check = false } = {}) =>
    job.op === "create" ? create(job, { check }) : job.op === "labels" ? label(job) : update(job, { check });

  /**
   * Is it Trilium that answers here, and does it take this token? Asked before
   * a waiting job is given up on: a wrong address answers every request with a
   * 404 too, and that is not Trilium refusing a note.
   */
  async function isTrilium() {
    try {
      const info = await getJson("/app-info");
      return !!(info && info.appVersion);
    } catch {
      return false;
    }
  }

  return { call, getJson, parse, write, isTrilium, pointsMap };
}

module.exports = { DEFAULT_URL, TOOL_TIMEOUT_MS, etapiBase, settings, request, problem, etapi, vault, NoAnswer, Refused };
