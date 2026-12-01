// SessionStart hook: the vault-first rule. The vault is Trilium Notes and
// nothing else. When Trilium doesn't answer, the rule says so: writing goes
// into the queue, reading is not possible, and no other vault takes its place.
// When Trilium answers, what waits in the queue is written out first.
// Then the rule about open points (open-points.cjs), except in JARVIS' own
// runs other than the chat.
const trilium = require("../lib/trilium.cjs");
const queueLib = require("../lib/queue.cjs");
const points = require("../lib/open-points.cjs");
const { hookInput, markSession } = require("../lib/state.cjs");

/** A session shouldn't wait long to start: what is left follows at the next call. */
const FLUSH_MS = 20_000;
const REQUEST_MS = 10_000;

const RULE = [
  "trilium-vault rule — VAULT-FIRST: before planning, reasoning, or writing code,",
  "consult the second-brain vault FIRST. The vault is in Trilium Notes and nowhere else",
  "(not SharePoint, not a local folder): use the trilium tools (search_notes, read_note;",
  "create_note and update_note where allowed). Find the root note CLAUDE.md, the project's",
  "Index.md and architecture notes, and the most recent logs. Text notes are HTML.",
  "Don't work from assumptions — if it's not in the vault or the code, ask.",
  "After EVERY git commit, update the vault (session log + affected notes).",
  "If this session also got a vault rule from sharepoint-vault, this one counts."
].join(" ");

const writes = (n) => `${n} queued write${n === 1 ? "" : "s"}`;

/** Write out what waits, and say what happened. Never throws: the rule comes first. */
async function writeOut(s, q) {
  const lines = [];
  try {
    const flushed = await queueLib.drain(q, trilium.vault(s, { timeoutMs: REQUEST_MS }), { flushMs: FLUSH_MS });
    if (!flushed) return lines;
    if (flushed.written) lines.push(`trilium-vault: ${writes(flushed.written)} ${flushed.written === 1 ? "was" : "were"} written to Trilium just now.`);
    const refused = flushed.refused.filter((r) => !r.unreadable);
    if (refused.length) {
      const what = refused.map((r) => `"${r.entry.title || r.entry.noteId}" (${r.reason})`).join(", ");
      lines.push(`trilium-vault: Trilium refused ${writes(refused.length)}; set aside in ${q.asideDir}, not written: ${what}. Tell Dennis.`);
    }
    const unreadable = flushed.refused.length - refused.length;
    if (unreadable) lines.push(`trilium-vault: ${unreadable} unreadable file${unreadable === 1 ? "" : "s"} from the queue set aside in ${q.asideDir}. Tell Dennis.`);
    if (flushed.waiting) {
      lines.push(`trilium-vault: ${writes(flushed.waiting)} still wait${flushed.waiting === 1 ? "s" : ""}` +
        (flushed.why ? ` (Trilium stopped answering: ${flushed.why})` : "") + "; they follow at the next trilium call.");
    }
  } catch {
    // the queue stays as it is; the next call tries again
  }
  return lines;
}

function say(lines) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: lines.join(" ")
    }
  }));
}

async function main() {
  const input = await hookInput();
  // First of all: sharepoint-vault's hooks look for this mark and then say nothing.
  markSession(input.session_id);

  const s = trilium.settings();
  const q = queueLib.open();
  const why = await trilium.problem(s);
  const lines = [];
  if (why && !s.token) {
    lines.push(
      "trilium-vault: Trilium is not set up on this machine (" + why + "). The trilium tools can't read or",
      "write until the token is set: /plugin configure trilium-vault@jarvis, or in JARVIS under",
      "Instellingen → Vault. Say so in your answer."
    );
  } else if (why) {
    const waiting = q.count();
    lines.push(
      "trilium-vault: Trilium doesn't answer right now: " + why + ".",
      "Reading the vault is not possible until it does: say so in your answer, don't guess, and",
      "don't take SharePoint or a local folder for the vault instead.",
      "Writing still works: create_note and update_note put the write in a queue on this machine" +
        (waiting ? ` (${waiting} waiting)` : "") + ", and it is written as soon as Trilium answers again."
    );
  } else {
    const before = q.asideCount();
    lines.push(...(await writeOut(s, q)));
    // Refused earlier, in another session: still there for a human, said without the story.
    if (before) {
      lines.push(`trilium-vault: ${before} write${before === 1 ? "" : "s"} that Trilium refused earlier ${before === 1 ? "is" : "are"} set aside in ${q.asideDir}.`);
    }
  }
  lines.push(...rules());
  say(lines);
}

function rules() {
  return points.wantsRules() ? [RULE, points.START_RULE] : [RULE];
}

// Whatever goes wrong here, the session still gets the rule.
main().catch(() => say(rules()));
