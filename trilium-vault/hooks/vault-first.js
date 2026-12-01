// SessionStart hook: the vault-first rule. The vault is Trilium Notes and
// nothing else. When Trilium doesn't answer, the rule says so; no other vault
// takes its place.
const { settings, problem } = require("../lib/trilium.cjs");
const { hookInput, markSession } = require("../lib/state.cjs");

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

async function main() {
  const input = await hookInput();
  // First of all: sharepoint-vault's hooks look for this mark and then say nothing.
  markSession(input.session_id);

  const s = settings();
  const why = await problem(s);
  const lines = [];
  if (why && !s.token) {
    lines.push(
      "trilium-vault: Trilium is not set up on this machine (" + why + "). The trilium tools can't read or",
      "write until the token is set: /plugin configure trilium-vault@jarvis, or in JARVIS under",
      "Instellingen → Vault. Say so in your answer."
    );
  } else if (why) {
    lines.push(
      "trilium-vault: Trilium doesn't answer right now: " + why + ".",
      "Reading the vault is not possible until it does: say so in your answer, don't guess, and",
      "don't take SharePoint or a local folder for the vault instead."
    );
  }
  lines.push(RULE);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: lines.join(" ")
    }
  }));
}

main();
