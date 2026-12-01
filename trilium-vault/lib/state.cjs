// What trilium-vault keeps on this machine: ~/.local/state/trilium-vault/
// (in JARVIS' pod that is under /data, so it survives a restart).
//
//   sessions/<session id>   a mark per Claude Code session in which this
//                           plugin's start hook ran. The sharepoint-vault
//                           plugin looks for it and then keeps its own vault
//                           rules to itself: one set of rules, Trilium's.
//   queue/, apart/, lock,   the queue of writes that couldn't reach Trilium
//   tmp/                    (queue.cjs).
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Marks older than this are swept: no session lasts that long. */
const MARK_DAYS = 30;

function stateDir(env = process.env) {
  return (env.TRILIUM_VAULT_STATE_DIR || "").trim() || path.join(os.homedir(), ".local", "state", "trilium-vault");
}

/** A session id as Claude Code gives it, when it is safe as a file name. */
function sessionName(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : "";
}

/** Leave this session's mark, and sweep the old ones. Never throws: a mark
 *  that can't be written only means sharepoint-vault speaks too. */
function markSession(id, dir = stateDir(), now = Date.now()) {
  const name = sessionName(id);
  if (!name) return false;
  const sessions = path.join(dir, "sessions");
  try {
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, name), "");
    for (const f of fs.readdirSync(sessions)) {
      const p = path.join(sessions, f);
      if (now - fs.statSync(p).mtimeMs > MARK_DAYS * 86_400_000) fs.rmSync(p, { force: true });
    }
    return true;
  } catch {
    return false;
  }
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

module.exports = { stateDir, sessionName, markSession, hookInput };
