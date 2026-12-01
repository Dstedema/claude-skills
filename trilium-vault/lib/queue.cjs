// The queue: a write that can't reach Trilium waits on this machine and is
// written later, once, in the order it was asked.
//
// In the plugin's state folder (state.cjs):
//
//   queue/<number>-<pid>-<random>.json   one job per file. The number is the
//                                        time in ms, or one more than the last
//                                        job waiting: sorted by name is the
//                                        order to write in.
//   apart/                               jobs Trilium refused, with the reason
//                                        in them. Nothing reads them again; they
//                                        are there for a human.
//   lock                                 who is writing the queue out now.
//   tmp/                                 files on their way: a job is written
//                                        there and renamed into place, so nobody
//                                        ever reads half a job.
//
// A job: { v: 1, op: "create" | "update" | "labels", noteId, parentNoteId,
// title, content, labels, at, tried }. "labels" gives a note that exists
// labels ([{ name, value }]); a new note can bring its own. An open point is a
// create with into: "openPunten" and its project (open-points.cjs): its parent
// is looked up when it is written. A new note's id is chosen here, before anything is
// sent, and given to Trilium: the id a session gets for a waiting note is the
// id the note will have. `tried` counts how often the job went out. It is
// raised on disk before a request leaves, so after a crash a job that may
// already have reached Trilium is recognised and checked first, not sent blind.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { stateDir } = require("./state.cjs");
const { NoAnswer, Refused } = require("./trilium.cjs");

/** A lock nobody refreshed for this long was left behind. One job is at most
 *  five requests of 45 s, and the lock is refreshed before every job. */
const STALE_MS = 5 * 60_000;
/** How long a write waits for another session that is writing the queue out. */
const LOCK_WAIT_MS = 10_000;
/** How long one call keeps writing out what waits before it gets on with its own. */
const FLUSH_MS = 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** A Trilium note id of our own making: 12 letters and digits, as Trilium's are. */
function newNoteId() {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  while (id.length < 12) {
    for (const b of crypto.randomBytes(16)) {
      // 248 = 4 × 62: every character equally likely.
      if (b < 248 && id.length < 12) id += abc[b % 62];
    }
  }
  return id;
}

function validJob(e) {
  return !!e && typeof e === "object" && (e.op === "create" || e.op === "update" || e.op === "labels") && typeof e.noteId === "string" && e.noteId.length > 0;
}

function open(dir = stateDir()) {
  const queueDir = path.join(dir, "queue");
  const asideDir = path.join(dir, "apart");
  const tmpDir = path.join(dir, "tmp");
  const lockFile = path.join(dir, "lock");
  const mkdir = (d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  function names(d = queueDir) {
    try {
      return fs.readdirSync(d).filter((f) => f.endsWith(".json")).sort();
    } catch {
      return [];
    }
  }

  /** All of it or nothing: a reader sees the old file or the new one. */
  function put(file, entry) {
    mkdir(tmpDir);
    const tmp = path.join(tmpDir, `${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(entry, null, 1));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }

  /** Behind everything that waits. Needs no lock: the name is ours alone. */
  function add(entry) {
    mkdir(queueDir);
    const last = names().at(-1);
    const seq = Math.max(Date.now(), last ? Number(last.split("-")[0]) + 1 || 0 : 0);
    const name = `${String(seq).padStart(15, "0")}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`;
    put(path.join(queueDir, name), entry);
    return name;
  }

  const save = (name, entry) => put(path.join(queueDir, name), entry);
  const remove = (name) => fs.rmSync(path.join(queueDir, name), { force: true });

  /** Out of the queue, kept for a human, with why. Returns where it went. */
  function setAside(name, entry, reason) {
    mkdir(asideDir);
    const to = path.join(asideDir, name);
    if (entry) {
      put(to, { ...entry, refused: { at: new Date().toISOString(), reason } });
      remove(name);
    } else {
      fs.renameSync(path.join(queueDir, name), to); // unreadable: as it is
    }
    return to;
  }

  /** The job that is next, or null. A file that isn't a job is set aside and
   *  noted in `refused`, so it can't block the ones behind it. */
  function first(refused = []) {
    for (const name of names()) {
      let entry = null;
      try {
        entry = JSON.parse(fs.readFileSync(path.join(queueDir, name), "utf8"));
      } catch (err) {
        if (err.code === "ENOENT") continue; // written out by someone else just now
      }
      if (validJob(entry)) return { name, entry };
      try {
        refused.push({ unreadable: true, entry: { noteId: name }, reason: "onleesbaar bestand in de wachtrij", file: setAside(name, null) });
      } catch {
        // someone else moved it
      }
    }
    return null;
  }

  /** The first waiting job this says yes to, or null. */
  function findWaiting(test) {
    for (const name of names()) {
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(queueDir, name), "utf8"));
        if (validJob(entry) && test(entry)) return { name, entry };
      } catch {
        // not a job: first() deals with it
      }
    }
    return null;
  }

  /** A new note that still waits, by the id it was given. */
  const waitingCreate = (noteId) => findWaiting((e) => e.op === "create" && e.noteId === noteId);

  /** True when a lock was left behind and is out of the way now. */
  function breakStale() {
    let seen;
    let stat;
    try {
      seen = fs.readFileSync(lockFile, "utf8");
      stat = fs.statSync(lockFile);
    } catch {
      return true; // gone meanwhile
    }
    const pid = Number(seen.split(" ")[0]);
    const dead = Number.isInteger(pid) && pid > 0 && !alive(pid);
    if (!dead && Date.now() - stat.mtimeMs < STALE_MS) return false;
    // Move it away under a name of our own: of two that try, one loses the rename.
    const grave = `${lockFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.renameSync(lockFile, grave);
    } catch {
      return true;
    }
    // Someone may have cleared the old lock and taken a new one between our
    // look and our rename: then what we moved is theirs, and it goes back.
    let moved = "";
    try {
      moved = fs.readFileSync(grave, "utf8");
    } catch {
      // nothing to compare
    }
    let back = false;
    if (moved !== seen) {
      try {
        fs.linkSync(grave, lockFile);
        back = true;
      } catch {
        // a third one took it meanwhile
      }
    }
    fs.rmSync(grave, { force: true });
    return !back;
  }

  /**
   * Who writes the queue out: one process at a time. Resolves to the lock, or
   * to null when another process still holds it after waitMs. Even if two ever
   * held it at once nothing would be written twice (the ids and the checks see
   * to that); the lock keeps the order and saves the double work.
   */
  async function lock(waitMs = 0) {
    mkdir(dir);
    const mine = `${process.pid} ${crypto.randomBytes(8).toString("hex")}`;
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        fs.writeFileSync(lockFile, mine, { flag: "wx", mode: 0o600 });
        return {
          /** Still at it. */
          beat() {
            try {
              const now = new Date();
              fs.utimesSync(lockFile, now, now);
            } catch {
              // the next job will try again
            }
          },
          release() {
            try {
              if (fs.readFileSync(lockFile, "utf8") === mine) fs.unlinkSync(lockFile);
            } catch {
              // already gone
            }
          },
        };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      if (breakStale()) continue;
      if (Date.now() >= until) return null;
      await sleep(50);
    }
  }

  return {
    dir,
    asideDir,
    count: () => names().length,
    asideCount: () => names(asideDir).length,
    add,
    save,
    remove,
    setAside,
    first,
    findWaiting,
    waitingCreate,
    lock,
  };
}

/**
 * Write out what waits, oldest first, until the queue is empty, Trilium stops
 * answering, or the time is up. The caller holds the lock.
 *
 * `vault.write(job, { check })` (trilium.cjs) does one job and throws NoAnswer
 * (Trilium didn't answer: the job stays and everything behind it waits) or
 * Refused (Trilium said no to this job: it is set aside and the next one goes).
 * `fresh` names the job of the call itself: a refusal of that one goes back to
 * the session instead of aside.
 *
 * Before the first job is set aside, `vault.isTrilium()` has to say that it
 * really is Trilium answering: a wrong address says 404 to everything, and
 * that must not empty the queue into apart/.
 */
async function flush(q, vault, { lock, until = Infinity, fresh = "" } = {}) {
  const out = { written: 0, refused: [], why: null, late: false, fate: new Map() };
  let itIsTrilium = false;
  for (;;) {
    const job = q.first(out.refused);
    if (!job) break;
    if (Date.now() > until) {
      out.late = true;
      break;
    }
    const { name, entry } = job;
    // A job that went out before may be in Trilium already: look first.
    const check = entry.tried > 0;
    entry.tried = (entry.tried || 0) + 1;
    q.save(name, entry); // on disk before the request leaves
    if (lock) lock.beat();
    try {
      const result = await vault.write(entry, { check });
      q.remove(name);
      if (name !== fresh) out.written++;
      out.fate.set(name, { written: result || {} });
    } catch (err) {
      if (err instanceof Refused && name === fresh) {
        // Asked just now: the session hears it, nothing to keep.
        q.remove(name);
        out.fate.set(name, { refused: err });
        continue;
      }
      if (err instanceof Refused) {
        itIsTrilium = itIsTrilium || (await vault.isTrilium());
        if (!itIsTrilium) {
          out.why = "op dit adres antwoordt iets anders dan Trilium";
          break;
        }
        const file = q.setAside(name, entry, err.message);
        out.refused.push({ entry, reason: err.message, file });
        out.fate.set(name, { aside: err, file });
        continue;
      }
      // No answer (or something nobody foresaw): keep it, and stop here.
      out.why = err instanceof NoAnswer ? err.message : `onverwachte fout (${err && err.message})`;
      break;
    }
  }
  out.waiting = q.count();
  return out;
}

const NOTHING = () => ({ written: 0, refused: [], why: null, late: false, fate: new Map(), waiting: 0 });

/**
 * One write from a session. With nothing waiting it goes straight to Trilium;
 * when Trilium doesn't answer it is queued. With something waiting it goes
 * behind that, and the queue is written out in order, this write last. A
 * change to a new note that still waits joins that note's job.
 *
 * Resolves to { state: "written" | "queued" | "refused", ... }; a refusal of a
 * direct write is thrown as Refused.
 */
async function submit(q, vault, entry, { waitMs = LOCK_WAIT_MS, flushMs = FLUSH_MS } = {}) {
  /** Into the queue; when even that fails, the session must hear that nothing was kept. */
  const keep = (job, why) => {
    try {
      return q.add(job);
    } catch (err) {
      throw new Error(`${why ? `Trilium antwoordt niet: ${why}. ` : ""}In de wachtrij zetten lukte niet (${err.message}): er is niets bewaard`);
    }
  };

  if (q.count() === 0) {
    try {
      return { state: "written", result: (await vault.write(entry, { check: false })) || {}, flushed: NOTHING() };
    } catch (err) {
      if (!(err instanceof NoAnswer)) throw err;
      // It may have reached Trilium all the same: checked before it goes again.
      keep({ ...entry, tried: 1 }, err.message);
      return { state: "queued", why: err.message, waiting: q.count(), flushed: NOTHING() };
    }
  }

  const lock = await q.lock(waitMs);
  if (!lock) {
    // Another session is writing the queue out and isn't done: this one joins the back.
    keep(entry);
    return { state: "queued", busy: true, waiting: q.count(), flushed: NOTHING() };
  }
  try {
    let name;
    let merged = false;
    const waiting = entry.op === "update" || entry.op === "labels" ? q.waitingCreate(entry.noteId) : null;
    if (waiting) {
      if (entry.content !== undefined) waiting.entry.content = entry.content;
      if (entry.title !== undefined) waiting.entry.title = entry.title;
      if (entry.labels) {
        // Same name: the newer value. The new note gets them when it is written.
        const by = new Map((waiting.entry.labels || []).map((l) => [l.name, l]));
        for (const l of entry.labels) by.set(l.name, l);
        waiting.entry.labels = [...by.values()];
      }
      q.save(waiting.name, waiting.entry);
      name = waiting.name;
      merged = true;
    } else {
      name = keep(entry);
    }
    const flushed = await flush(q, vault, { lock, until: Date.now() + flushMs, fresh: merged ? "" : name });
    const fate = flushed.fate.get(name) || {};
    const base = { merged, flushed, waiting: flushed.waiting };
    if (fate.written) return { ...base, state: "written", result: fate.written };
    if (fate.refused) return { ...base, state: "refused", error: fate.refused };
    if (fate.aside) return { ...base, state: "refused", error: fate.aside, file: fate.file };
    return { ...base, state: "queued", why: flushed.why, late: flushed.late };
  } finally {
    lock.release();
  }
}

/**
 * Before a read, or at the start of a session: write out what waits, if nobody
 * else is doing that right now. Resolves to what flush gives, or null when
 * there was nothing to do or another process holds the lock.
 */
async function drain(q, vault, { flushMs = FLUSH_MS } = {}) {
  if (q.count() === 0) return null;
  const lock = await q.lock(0);
  if (!lock) return null;
  try {
    return await flush(q, vault, { lock, until: Date.now() + flushMs });
  } finally {
    lock.release();
  }
}

module.exports = { open, newNoteId, flush, submit, drain, STALE_MS, LOCK_WAIT_MS, FLUSH_MS };
