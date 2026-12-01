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
    const req = lib.request(u, { method, headers, rejectUnauthorized: false }, (res) => {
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
/** Statuses that say "not now" rather than "not this". */
const notNow = (status) => status >= 500 || status === 408 || status === 429;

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
    let message = res.text.slice(0, 300);
    try {
      message = JSON.parse(res.text).message || message;
    } catch {
      // not JSON: keep the text
    }
    if (tokenRefused(res.status)) throw new NoAnswer(`het ETAPI-token wordt geweigerd (${res.status})`, res.status);
    if (notNow(res.status)) throw new NoAnswer(`Trilium antwoordt met HTTP ${res.status}${message ? `: ${message}` : ""}`, res.status);
    throw new Refused(`Trilium ${res.status}: ${message}`, res.status);
  }

  const getJson = async (path) => {
    const raw = await call("GET", path);
    return raw ? JSON.parse(raw) : null;
  };

  return { call, getJson };
}

module.exports = { DEFAULT_URL, TOOL_TIMEOUT_MS, etapiBase, settings, request, problem, etapi, NoAnswer, Refused };
