// PostToolUse (Bash) hook: after a git commit, remind Claude to update the vault
// in Trilium. Reads the tool-call JSON on stdin; only fires when the command was
// a git commit. It doesn't ask Trilium anything: when Trilium doesn't answer,
// the tools say so themselves.
// The open points (open-points.cjs) are named too, except in JARVIS' own runs
// other than the chat.
const { hookInput } = require("../lib/state.cjs");
const points = require("../lib/open-points.cjs");

hookInput().then((input) => {
  const cmd = (input.tool_input && input.tool_input.command) || "";
  const isCommit = /\bgit\b[\s\S]*\bcommit\b/.test(cmd);
  const isNoop = /--dry-run/.test(cmd);
  if (!isCommit || isNoop) return;

  const msg = [
    "You just ran a git commit. trilium-vault rule — UPDATE THE VAULT NOW,",
    "before continuing. The vault is in Trilium Notes: with the trilium tools, add a",
    "session-log note titled YYYY-MM-DD-HHMM-<slug> under the project's logs note (commit",
    "hash + summary + decisions taken + open items), and update any affected architecture/",
    "Decisions/Mistakes notes (read them first: update_note replaces all content).",
    "New knowledge not derivable from code -> a note."
  ].concat(points.wantsRules() ? [points.COMMIT_RULE] : []).join(" ");

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: msg
    }
  }));
});
