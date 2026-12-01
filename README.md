# CLaude plugins

Personal Claude Code plugin marketplace for Dennis Stedema. Install once per
machine from this repo; updates arrive via `git pull` + `/plugin update`.

## Plugins

- **trilium-vault** — the second brain vault in Trilium Notes, and the only
  vault Dennis uses. Its own dependency-free MCP server (`mcp/trilium.mjs`,
  Trilium's ETAPI) gives `search_notes`, `read_note`, `create_note` and
  `update_note`, plus three for open points (below); nothing deletes, and Trilium keeps a revision of a note
  before it changes. Ships hooks that enforce two rules: **vault-first**
  (consult the vault at session start, before working) and **update-the-vault
  after every git commit**. Hooks run `node` and inject a reminder into
  context; they need the plugin installed on a real Claude Code CLI.
  When Trilium doesn't answer (checked at session start, 8 s; the tools wait up
  to 45 s), the rule and the tools say so. There is no other vault to fall back
  on. Trilium's certificate is never checked (`lib/trilium.cjs`): a self-signed
  one is fine.
  **The queue.** A write that can't reach Trilium (no connection, too late, a
  5xx, a redirect to a login page, a refused token) waits in
  `~/.local/state/trilium-vault/queue/`, one JSON file per job, and the tool
  says so with how many wait. It is written, oldest first, at the next call
  that reaches Trilium and at the start of every session (the start hook, at
  most 20 s), before anything newer. A new note gets its id from the tool
  before anything is sent, and Trilium is told to use it: the id a session gets
  for a waiting note is the note's id, so it can be updated while it waits (the
  change joins the waiting job) and afterwards. That id is also why nothing is
  written twice: a job that went out before first asks whether the note is
  there, and an update first compares with what is there. What Trilium refuses
  (a 4xx that is about the note) is moved to `apart/` with the reason and
  reported; it doesn't hold up the rest, and nothing writes it again by itself.
  A note under a parent that no longer exists is refused that way too. Reading
  never comes from the queue. One process writes the queue out at a time
  (`lock`); a lock left by a dead process is taken over.
  Set it once per machine in `/config` (or `/plugin configure
  trilium-vault@jarvis`): `trilium_url`, `trilium_token` (kept in Claude Code's
  secure storage), `notes_dir` (the note at the root that new notes go under,
  default `jarvis`) and `jarvis_dir`. Restart Claude Code after a change.
  With `jarvis_dir` set to a Jarvis checkout that has the AL indexer
  (`src/tools/code/al`) and its `node_modules`, a `git push` in a Business
  Central AL repo (an `app.json` in the root) runs `npm run al:index` there in
  the background, so the "AL Codebases" tree in Trilium follows the shared code.
  Log: `~/.cache/trilium-vault/al-index-<repo>.log` (Windows:
  `%LOCALAPPDATA%\trilium-vault`).
  In JARVIS, Instellingen → Vault sets the address, the token and the notes
  note at every start.
  **Open points.** Three more tools keep one list of what sessions leave for
  later (`lib/open-points.cjs`): `open_points { project? }` (default: the
  session's project, `"*"` for all), `add_open_point { title, detail?,
  project?, ticket?, uitLog? }` and `close_open_point { noteId, status: klaar |
  vervallen, how? }`. Every point is a text note under **Open punten van
  dennis** at the root (found by its label `openPuntenMap`; without it, by that
  title among the root's children, and then labelled; a second one is never
  made), with the labels `openPunt`, `project`, `status`, `ticket`, `map`,
  `sessie`, `afgesloten`, `hoe`, `uitLog` (and `naarDev`, `venster`, which
  JARVIS sets). The project defaults to the repository's folder name (in a git
  worktree: the repository it belongs to); `map` is the session's folder and
  `sessie` its id (`CLAUDE_CODE_SESSION_ID`), for JARVIS' Naar dev. An open
  point with the same title in the project (capitals and spaces don't count)
  is not added twice, also not from the queue. Adding and closing go through
  the queue (a job can carry labels; a `labels` job sets them on a note that
  exists, and joins a new note that still waits); `open_points` is a read and
  says so when Trilium doesn't answer. The start hook asks to look at
  `open_points` first, the commit hook to add and close points. A run of
  JARVIS (`JARVIS_RUN` set to its tool profile) gets neither rule unless it is
  the chat, and writes to project `Algemeen` unless it names one.
- **sharepoint-vault** — read/write a second brain vault that lives in
  SharePoint: SharePoint and OneDrive only. Windows and WSL use the local
  OneDrive-synced folder (WSL via `/mnt/c/Users/*/OneDrive - BeBo Vloeren/...`);
  pure Linux/macOS use the Microsoft 365 connector. Ships the same two rules as
  hooks (vault-first, update after every commit), for the SharePoint vault. It
  has no settings and, since 0.6.0, no Trilium tools: those moved to
  trilium-vault.
  **Both installed:** a session gets one set of vault rules, Trilium's.
  trilium-vault's start hook leaves a mark for the session
  (`~/.local/state/trilium-vault/sessions/<session id>`), and sharepoint-vault's
  hooks say nothing in a session that has one. At session start they wait for
  the mark for at most 2 s, and only on a machine where trilium-vault was used
  in the last week. The sharepoint-vault skill stays listed, for when
  SharePoint or OneDrive is asked for by name.
- **bebo-docs** — turn a Markdown file into a Bebo-huisstijl `.html` + `.pdf`
  (red `#E30613` title page, numbered chapters, styled tables) with
  `node scripts/build-bebo-pdf.mjs <doc.md>`. Node only, no dependencies; the
  PDF renders via headless Edge or Chrome. Also carries the document standard:
  the GAC-compatible FO layout and Bebo's internal **FO 1.0 / FO 2.0** pro
  forma, plus an empty FO template.
- **lmstudio-workers** — use a local [LM Studio](https://lmstudio.ai) model as a
  worker pool. Claude stays the orchestrator (tools, files, judgment) and fans
  mechanical text work — summarize these N files, extract fields, classify a
  list, draft boilerplate — out to your own hardware via `worker_batch`, instead
  of spending context or cloud subagents. Ships a stdlib-only Python MCP server
  (no npm, no pip, no venv) that adapts MCP to LM Studio's OpenAI-compatible
  API. Requires LM Studio's local server running and one instruct/chat model
  downloaded.

## Install (per machine)

```
# in Claude Code
/plugin marketplace add <git-url-of-this-repo>
/plugin install trilium-vault@jarvis        # the vault in Trilium
/plugin configure trilium-vault@jarvis      # address, token, notes note
/plugin install sharepoint-vault@jarvis     # only for a vault in SharePoint
```

**Coming from sharepoint-vault 0.5 with the vault set to trilium:** install
trilium-vault and enter its settings again (a new plugin starts without any),
then remove sharepoint-vault unless you still want its SharePoint rules.
Permission rules that name the old tools
(`mcp__plugin_sharepoint-vault_trilium__…`) must be renamed to
`mcp__plugin_trilium-vault_trilium__…`.

For local development you can point at the folder directly:

```
/plugin marketplace add C:\Jarvis\jarvis-plugins        # Windows
/plugin marketplace add /path/to/jarvis-plugins          # Linux/macOS
```

## Update

```
git -C <repo> pull
/plugin update trilium-vault@jarvis
```

## Layout

```
jarvis-plugins/
  .claude-plugin/marketplace.json     # marketplace manifest (lists plugins)
  trilium-vault/                      # a plugin
    .claude-plugin/plugin.json        # plugin manifest, with its settings (userConfig)
    .mcp.json                         # the trilium server, fed by those settings
    hooks/                            # vault-first, after-commit, AL index after a push
    lib/                              # what the hooks and the server share (.cjs)
    mcp/trilium.mjs                   # Trilium ETAPI as MCP tools
    skills/trilium-vault/SKILL.md     # the skill
  sharepoint-vault/
    .claude-plugin/plugin.json        # no settings
    hooks/                            # vault-first + after-commit rules, for SharePoint
    skills/sharepoint-vault/SKILL.md
  bebo-docs/
    .claude-plugin/plugin.json
    skills/bebo-docs/SKILL.md
    skills/bebo-docs/scripts/         # build-bebo-pdf.mjs
    skills/bebo-docs/assets/          # bebo-logo.png
    skills/bebo-docs/templates/       # functioneel-ontwerp.md
  lmstudio-workers/
    .claude-plugin/plugin.json
    .mcp.json                         # registers the MCP server via ${CLAUDE_PLUGIN_ROOT}
    server/lmstudio_worker.py         # stdlib-only MCP stdio server
    skills/lmstudio-workers/SKILL.md
  README.md
```
