// Is the trilium-vault plugin speaking in this session? Then the vault is
// Trilium, and this plugin keeps its vault rules to itself: a session gets one
// set of vault rules, never two that contradict each other.
//
// trilium-vault's start hook leaves a mark per session:
// ~/.local/state/trilium-vault/sessions/<session id>. Both plugins' hooks start
// at the same moment, so at session start this waits a little for the mark, but
// only on a machine where trilium-vault was in use in the last week. Where it
// never ran there is nothing to wait for.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const WAIT_MS = 2000;
const RECENT_DAYS = 7;

function sessionsDir(env = process.env) {
  const dir = (env.TRILIUM_VAULT_STATE_DIR || "").trim() || path.join(os.homedir(), ".local", "state", "trilium-vault");
  return path.join(dir, "sessions");
}

/** A session id as Claude Code gives it, when it is safe as a file name. */
function sessionName(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : "";
}

/** trilium-vault's start hook ran in this session. */
function marked(id) {
  const name = sessionName(id);
  if (!name) return false;
  try {
    return fs.existsSync(path.join(sessionsDir(), name));
  } catch {
    return false;
  }
}

function recentlyUsed(now = Date.now()) {
  try {
    return now - fs.statSync(sessionsDir()).mtimeMs < RECENT_DAYS * 86_400_000;
  } catch {
    return false;
  }
}

/** At session start: the mark is there, or comes within the wait. */
async function startsHere(id, waitMs = WAIT_MS) {
  if (marked(id)) return true;
  if (!sessionName(id) || !recentlyUsed()) return false;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
    if (marked(id)) return true;
  }
  return false;
}

/** What a hook gets on stdin, parsed; {} when there is nothing usable. Doesn't
 *  wait forever for a stdin nobody closes. */
function hookInput(stdin = process.stdin, waitMs = 1000) {
  return new Promise((resolve) => {
    let data = "";
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      // A stdin that stays open must not keep the hook alive.
      if (typeof stdin.pause === "function") stdin.pause();
      if (typeof stdin.unref === "function") stdin.unref();
      try {
        const parsed = JSON.parse(data.replace(/^﻿/, "").trim() || "{}");
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(done, waitMs);
    stdin.on("data", (c) => (data += c));
    stdin.on("end", done);
    stdin.on("error", done);
  });
}

module.exports = { marked, startsHere, hookInput };
