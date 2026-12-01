---
name: trilium-vault
description: >-
  Read and write Dennis' second brain / instruction vault in Trilium Notes,
  with this plugin's trilium tools, so the same vault is the source of truth
  on every machine. Use this whenever the task involves the vault, the
  "second brain", saving or recalling notes, project context, session logs or
  standing instructions — instead of the local filesystem, SharePoint or the
  local memory MCP.
---

# Trilium vault — Dennis' second brain

The vault is a tree of notes in **Trilium Notes**. It is the only vault: not a
folder on this machine, and not SharePoint. Every machine reaches the same
Trilium, so what one session writes the next one finds.

## Tools

This plugin's own MCP server gives four tools (deferred: load them with
ToolSearch, query `trilium`):

- `search_notes` — Trilium search: keywords for full text, `"exact phrase"` in
  double quotes, `#label` for a label. Returns note ids and titles.
- `read_note` — one note's title, type and content. Text notes are HTML.
- `create_note` — a new text note, as HTML (`<p>`, `<h2>`, `<ul><li>`,
  `<a href>`, `<code>`). Without `parentNoteId` it goes under the note named by
  the setting **notes_dir** (default `jarvis`) at the root.
- `update_note` — replace a note's content, its title, or both. It replaces
  *all* content, so read the note first. Trilium keeps a revision of the note
  as it was.

Nothing can be deleted. Which of these a session may use is up to whoever runs
Claude: in JARVIS every agent may search and read, only the chat may write.

## How the vault is laid out

The same shape the vault always had, as notes instead of files:

- a note `CLAUDE.md` with the vault-wide standing instructions (authoritative,
  second only to what Dennis says in the conversation);
- one note per project at the root, with under it an `Index.md` (or `README`)
  and the notes `architecture` (or `Context`), `Decisions`, `Mistakes` and
  `logs`, each with their notes as children;
- a session log is a note titled `YYYY-MM-DD-HHmm-<slug>` under the project's
  `logs`.

Find a place by searching for its title and reading what is under it; put a
new note where its kind belongs by giving `create_note` that note's id as
`parentNoteId`. Don't invent a new layout. One idea per note.

**AL Codebases** is reference, generated from code: one note per object of
each Business Central app, for looking up what is live and how it interacts.
Don't write session or decision notes there. After a `git push` in an AL repo
the hook `al-index-on-push.js` reindexes that repo in the background through
the JARVIS indexer (setting **jarvis_dir**); the hook says so, or says why it
didn't. If it didn't, run `npm run al:index -- <repo>` in Jarvis.

## Two rules (from the vault's `CLAUDE.md`; the hooks repeat them)

1. **Vault first.** At the start of any substantive task, read the root note
   `CLAUDE.md`, the project's `Index.md` and architecture notes, and the most
   recent logs. Only then plan, propose or write code. Don't work from
   assumptions: if it's not in the vault or the code, ask.
2. **After every commit, update the vault.** Add a session-log note under the
   project's `logs` (commit hash, summary, decisions taken, open items) and
   update the architecture, Decisions and Mistakes notes it touches. Read a
   note before you update it.

## When Trilium doesn't answer

The rule at the start of the session says so, and a tool says "Trilium
antwoordt niet" with the reason. Reading is not possible then: say that in
your answer instead of guessing, and don't take another place for the vault.
When a tool says Trilium isn't set up (no token), say that as well.

## Settings

`/plugin configure trilium-vault@jarvis` (or `/config`): **trilium_url**,
**trilium_token** (Trilium → Opties → ETAPI), **notes_dir** and **jarvis_dir**.
Trilium's certificate is never checked: a self-signed one is fine. When Claude
runs inside JARVIS, JARVIS sets these from its own Instellingen → Vault at
every start.
