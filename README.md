# Notes

A notes app for Windows that opens from anywhere with **Ctrl+Alt+N**. It keeps your notes, Markdown files, Word documents, PDFs and code files in one place. Everything stays on your computer, and syncing goes through a git repository you own, not a cloud account.

![Notes in the light theme with the Rose colour scheme: the folder tree, a note with a checklist and a table](docs/screenshots/notes-light.png)

**Status:** in development. Notes runs on Windows 10 and 11, from source. Installers and a macOS version are planned.

## Contents
- [Install and run](#install-and-run)
- [What it does](#what-it-does)
- [Files it opens](#files-it-opens)
- [Companion tools](#companion-tools)
- [Vaults and git sync](#vaults-and-git-sync)
- [Claude Code panel](#claude-code-panel)
- [Control from scripts and agents](#control-from-scripts-and-agents)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Where your data lives](#where-your-data-lives)
- [Development](#development)
- [Licence](#licence)

## Install and run

You need Windows, [Node.js](https://nodejs.org) 26 (the current release) and [pnpm](https://pnpm.io) 12 (the versions Notes is developed with). Notes brings its own git (through [dugite](https://github.com/desktop/dugite), which `pnpm install` downloads, about 50 MB, so the install needs the network) for version history and sync, so you do not need git installed.

```
git clone https://github.com/celestinryf/notes-desktop.git
cd notes-desktop
pnpm install
pnpm start
```

`pnpm install:shortcuts` adds Notes to the Start Menu and the desktop and starts it.

- **The hotkey:** Ctrl+Alt+N shows or hides Notes from any app, and Esc hides it. If another app already holds Ctrl+Alt+N, Notes takes Ctrl+Shift+Alt+N, Ctrl+Alt+J or Ctrl+Alt+F12 and says which one in Settings. You can change it in Settings (Ctrl+,).
- **Optional programs:** Word and spreadsheet editing, LaTeX compiling and the Claude Code panel need other programs installed first; see [Companion tools](#companion-tools).
- **The tray:** closing the window hides Notes; the tray icon shows it again, starts a new note or sticky note, and quits.
- **Start at sign-in:** on by default, so the hotkey always works. Turn it off in Settings › General ("Start Notes when I sign in") or in the tray menu ("Start at login").

## What it does

**Writing**
- Markdown renders as you type: `## ` makes a heading, `- [ ] ` a checklist, `**bold**` bold. Tables, images and code blocks render too. Ctrl+E shows the Markdown source, and Markdown is what gets saved.
- Type `/` for a menu of blocks (headings, lists, checklist, quote, code, table, divider, today's date, a link to a note). Type `[[` to link to another note, or to create one and link it.
- If a note holds Markdown the rendered view cannot show faithfully, it opens as source with a notice, so just opening a note never rewrites it.
- Spelling suggestions are in the right-click menu.

**Finding and organising**
- **Command palette (Ctrl+P):** one box finds any note by title or text and runs every command, each listed with its shortcut. Type `>` to see commands only.
- **Find in a note (Ctrl+F)** highlights every match and steps through them; Ctrl+H replaces.
- **Search (Ctrl+Shift+F)** filters the list by title, text and tags, with matches highlighted.
- **Folders** nest as deep as you like. Drag notes and folders to move them. The note list shows folders with their notes inside, or one flat list (the switch is beside the sort menu).
- **Tags**, a **Pinned** view, a **Reminders** view and a **Trash** with Undo, restore, delete forever and empty trash.
- **Pinned notes stay on top.** In All notes, every pinned note comes first, wherever it lives. In a folder, that folder's pinned notes come first.
- **Sort** by last edited, newest or title.
- **Tabs and split view:** Ctrl+click opens a note in a new tab, and Split view puts a second side next to the first.
- **Books:** turn a folder into a book whose notes are pages in a set order, with page tabs, a reading view of the whole book, and export to one Markdown, HTML or PDF file. "Split into a book…" turns a long note into a book, one page per heading.
- **Related notes:** under each note, the notes it links to, the notes that link to it, and notes that share its tags.

**Each note**
- **Earlier versions (Ctrl+Shift+H):** Notes' own notes are saved to a local git history a few seconds after each change (on by default, in Settings › History). Preview an old version and restore it. Locked notes are left out.
- **Lock (Ctrl+L):** encrypts the note's text on disk with a password (scrypt and AES-256-GCM). The title stays visible. A forgotten password cannot be recovered.
- **Reminders (Ctrl+Shift+M):** a Windows notification when it is due.
- **Stick to the desktop (Ctrl+Shift+T):** the note becomes a small window on the desktop, with a colour, and edits flow both ways.
- **Attach files (Ctrl+Shift+O)** and **record a voice memo (Ctrl+Shift+G):** files are copied into Notes' own folder and linked from the note.
- **Read aloud (Ctrl+Shift+R)** with the system's voices, and **dictate (Ctrl+Shift+D)** through Windows speech recognition.
- **Share (Ctrl+Shift+S):** copy as Markdown, rich text or plain text, copy a link to the note, email it, or save it as PDF, HTML or Markdown.
- **Live share:** edit one note together with people on your local network, with no account or outside service. It is plain HTTP, and the random token in the link is its only protection: anyone on the network who has the link can edit the note until you stop sharing.
- **Print (Ctrl+Shift+P)**, duplicate, and export as Markdown.

**Appearance**
- Light and dark themes, following Windows by default (Ctrl+Shift+L switches). Colour schemes: Notes, Paper, Slate, Forest, Ocean, Rose, Sepia, or your own background, text and accent colours.
- Text size, a full-width or narrower writing column, always on top, and resizable panes.
- Hide the sidebar (Ctrl+\\) or the note list (Ctrl+Shift+\\). A hidden sidebar slides in when the pointer reaches the left edge.

![Notes in the dark theme with the Paper colour scheme](docs/screenshots/notes-dark.png)

## Files it opens

Open a file with Ctrl+O, **Open file…** at the bottom left, or by dropping it on the window. It becomes a note that edits the file itself, in its own format. Changes made by other programs show up while the note is open.

| Files | How they open |
|---|---|
| Markdown (`.md`) | The rendered editor, saved back as Markdown |
| Plain text (`.txt`) | A plain text box |
| LaTeX, code and config (`.tex`, `.py`, `.js`, `.json` and dozens more) | A code editor with highlighting and line numbers; `.tex` compiles when TeX is installed ([Companion tools](#companion-tools)) |
| `.csv`, `.tsv` | A table; Ctrl+E edits the text |
| Images (`.png`, `.jpg`, `.gif`, `.webp`, `.bmp`, `.ico`, `.avif`) | A viewer, fitted to the pane or at actual size |
| PDF | A viewer where you can highlight, add text, draw, sign, comment, fill forms and reorder pages. The original is backed up before each save |
| Word (`.docx`) | WordCraft when it is installed ([Companion tools](#companion-tools)); otherwise a simple editor for text, bold, italic and underline, with the document's layout |
| Spreadsheets (`.xlsx`, `.xls`, `.ods` and others) | Through GridCraft ([Companion tools](#companion-tools)); otherwise "Open with…" opens them in their own app |

- **Convert to…** saves a copy in another format (Markdown, text, HTML, Word or PDF) next to the original, and never overwrites a file. Copies made from a PDF or a spreadsheet keep only the text.
- Any other text file up to 4 MB opens as text.
- **Open with…** opens the file in its usual app.
- **Word, spreadsheets, spreadsheet search and LaTeX need other programs.** See [Companion tools](#companion-tools) for what to install.

![The command palette, in the light theme with the Rose colour scheme](docs/screenshots/command-palette.png)

## Companion tools

`pnpm install` is enough to run Notes, but several features come from other programs that are **not** in this repository. Without them Notes still starts and falls back, so a plain clone can look as if the feature does not exist. Install what you want, then restart Notes.

| Tool | Gives Notes | Without it | Where Notes finds it |
|---|---|---|---|
| [WordCraft](https://github.com/celestinryf/wordcraft) (our fork) | Full word processor for `.docx`, `.docm`, `.dotx`, `.dotm`, `.doc`, `.dot`, `.rtf`, `.odt` | `.docx` opens in the simple editor; the other formats show a banner and "Open in default app" | `~/wordcraft/dist/web`, or the folder in `NOTES_APP_WORDCRAFT_DIR` |
| [GridCraft](https://github.com/celestinryf/gridcraft) (our fork) | Spreadsheets: `.xlsx`, `.xlsm`, `.xls`, `.xlsb`, `.ods` | A banner and "Open with…" | `~/gridcraft/dist/web`, or the folder in `NOTES_APP_GRIDCRAFT_DIR` |
| [MarkItDown](https://github.com/microsoft/markitdown) | Search inside `.xlsx`, `.xls`, `.epub`, `.msg` and `.zip` files; "Convert to…" for spreadsheets | Search matches those files by name only | `markitdown` on PATH, or the file in `NOTES_APP_MARKITDOWN_BIN` |
| [Claude Code](https://github.com/anthropics/claude-code) | The Claude Code panel (Ctrl+Shift+A) | The panel says Claude Code was not found | `claude` on PATH, or the file in `NOTES_APP_CLAUDE_BIN` |
| [MiKTeX](https://miktex.org) or [TeX Live](https://tug.org/texlive/) | Compiling `.tex` files to PDF, with SyncTeX | "Compile" says it could not find TeX | `pdflatex` and `kpsewhich` on PATH, MiKTeX or TeX Live's usual folders, or the folder in `NOTES_APP_TEX_DIR` |

Install WordCraft and GridCraft from **the `celestinryf` forks**, not from `storytold/*`. Only the forks have the hosted mode Notes talks to (a `?host` page that takes the file from Notes and hands the saved bytes back). Upstream builds do not speak that protocol.

### How WordCraft and GridCraft connect

Both are Rust apps compiled to WebAssembly. Notes serves the build folder to itself as `wordcraft://app` and `gridcraft://app`, shows each in a frame, and sends it the file's bytes with `postMessage`. When you save, the frame sends the new bytes back and Notes writes them to the file, after checking the file did not change on disk meanwhile.

Build once per app (about the same steps for both). You need [Rust](https://rustup.rs) 1.90 or newer, the WebAssembly target, and [Trunk](https://trunkrs.dev):

```
rustup target add wasm32-unknown-unknown
cargo install trunk --locked
git clone https://github.com/celestinryf/wordcraft.git ~/wordcraft
cd ~/wordcraft/apps/wordcraft-web
trunk build --release
git clone https://github.com/celestinryf/gridcraft.git ~/gridcraft
cd ~/gridcraft/apps/gridcraft-web
trunk build --release
```

On Windows, `~` is `%USERPROFILE%` (`C:\Users\<you>`). The build lands in `dist/web` inside each repository, which is the folder Notes looks for. If you cloned somewhere else, set `NOTES_APP_WORDCRAFT_DIR` or `NOTES_APP_GRIDCRAFT_DIR` to that `dist/web` folder. Update later with `git pull` and `trunk build --release` again. On Windows the Rust build needs the Visual Studio Build Tools (C++ workload); on macOS it needs the Xcode command line tools (`xcode-select --install`).

To check they loaded, open a `.docx` or `.xlsx` in Notes: a ribbon should appear instead of the simple editor or the banner. Setting `NOTES_APP_NO_CRAFTS=1` (or `NOTES_APP_NO_WORDCRAFT=1`, `NOTES_APP_NO_GRIDCRAFT=1`) turns them off on purpose.

### The others

- **MarkItDown:** `pip install "markitdown[all]"` (needs Python and pip). Check with `markitdown --version`.
- **Claude Code:** `npm i -g @anthropic-ai/claude-code`, or the native installer. Run `claude` once in a terminal and sign in with a Claude account; Notes refuses to run it when it is set up to bill API credits.
- **TeX:** install MiKTeX or TeX Live with its default packages. Check with `pdflatex --version` and `kpsewhich article.cls`.

## Vaults and git sync

A vault is a folder of Markdown and text files that Notes shows as notes, in the same way as Obsidian. Add one in Settings › Vaults, either an existing folder or a git repository to clone.
- Subfolders become folders.
- A new note becomes a file named after its title. Renaming a note renames the file, moving it moves the file, and trash moves it to the vault's `.trash` folder.
- Changes made outside Notes, by another editor or by `git pull`, appear on their own.

For a vault that is a git repository with a remote, Notes syncs the way obsidian-git does. It commits 8 seconds after the last change, pulls with rebase, and pushes. It also syncs every few minutes (5 by default), and when Notes quits if a change is still waiting. Notes never resolves a conflict for you: the sync stops, your commit stays, and the vault's status says what happened. The folder keeps working in Obsidian or any other editor.

Notes' own notes have their history in a local git repository that tracks the notes folder. Settings › History can push it to a remote you choose, as a backup.

## Claude Code panel

Ctrl+Shift+A opens a panel that runs [Claude Code](https://github.com/anthropics/claude-code) on your notes and shows its output as it works.
- **Where it runs:** for one of Notes' own notes, or with no note open, Claude Code works in the notes folder; for a vault note, in the vault folder; for a file, in the file's folder. Its edits are the files themselves, so they show up as soon as it finishes.
- **What it may do:** with "Allow edits" off, a panel run can only read. "Open terminal" starts an ordinary interactive Claude Code session in the same folder, which that switch does not limit.
- **What it needs:** the `claude` command on your PATH, signed in with a Claude account. Notes refuses to run it when it is set up to bill API credits.

Settings › Agent files › **Add my agent files** links your coding agents' files (such as `CLAUDE.md`, `AGENTS.md`, and Claude Code's commands, output styles and memory) into an "Agent files" folder, where editing a note edits the real file.

## Control from scripts and agents

A running Notes listens for commands from programs on the same computer, so a script or an AI agent can do what would otherwise take clicks in Settings. Run them with `pnpm ctl <command> ...` (or `node scripts/notes-ctl.js`) from a clone of this repository; each answer is JSON on stdout.

```
pnpm ctl commands
pnpm ctl notes.find --query "media server"
pnpm ctl history.keepOut --title "Media Server - Reference" --on true
pnpm ctl history.remote.set --url https://github.com/<you>/notes-backup
```

| Command | What it does |
|---|---|
| `commands` | Lists every command with its arguments. Start here. |
| `ping`, `status` | Checks Notes is listening; version, number of notes and the history settings. |
| `notes.find` | Finds notes by title or file path and returns ids, titles and paths, never note text. |
| `history.keepOut` | Keeps one note out of the version history, or puts it back, chosen by `id`, `path` or `title`. A title that matches several notes is refused with the candidates listed. Past versions are not rewritten. |
| `app.update`, `app.restart` | `app.update` updates Notes to the newest version when it is behind, the same update as in Settings, and restarts it. `app.restart` quits Notes the normal way, saving everything first, and starts it again with the code on disk. Both answer before Notes quits. |
| `history.remote.get`, `history.remote.set` | Reads or sets the git remote the history is pushed to. Only `https://github.com/<owner>/<repo>` is accepted, and an empty `--url` clears it. Notes shows a notice in its window when this changes. |

The exit code says what happened: 0 answered, 1 refused by Notes (the reason is on stderr), 2 bad arguments, 3 Notes is not running or cannot be reached, 4 Notes is still working on the command after its deadline and may yet finish it, so check `status` before trying again.

How it is kept safe: Notes listens only on `127.0.0.1`, on a port it picks at start, and every request must carry a random token that Notes writes to `control.json` in its data folder (`%APPDATA%\notes-app`, or the folder in `NOTES_APP_DATA_DIR`), which only your account can read. Only the commands in the table exist; there is no command that reads note text or runs anything. Set `NOTES_APP_NO_CONTROL=1` to turn the channel off. Anything that can read your data folder can also edit your notes directly, so this adds no access that a program running as you did not already have.

New agent-facing actions go into the `COMMANDS` table in `src/control.mts`, each with a description and its arguments, and into `test/unit/control.test.js`.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl+Alt+N | Show or hide Notes from anywhere (changeable in Settings) |
| Esc | Hide Notes (closes a menu or dialog first) |
| Ctrl+P | Command palette: any note or command |
| Ctrl+N | New note |
| Ctrl+O | Open a file as a note |
| Ctrl+Shift+N | New folder |
| Ctrl+F | Find in this note (Enter, Shift+Enter or F3 to step); with no note open, or on a PDF, Word file, spreadsheet or picture, search the list |
| Ctrl+Shift+F | Search the note list |
| Ctrl+H | Find and replace |
| Ctrl+E | Markdown source or rendered view |
| Ctrl+D | Pin or unpin |
| Ctrl+S | Save now |
| Ctrl+B, Ctrl+I, Ctrl+K | Bold, italic, link |
| Ctrl+Shift+S | Share menu |
| Ctrl+Shift+H | Earlier versions |
| Ctrl+Shift+M | Remind me |
| Ctrl+L | Lock |
| Ctrl+Shift+O | Attach files |
| Ctrl+Shift+G | Record a voice memo |
| Ctrl+Shift+R | Read aloud |
| Ctrl+Shift+D | Dictate |
| Ctrl+Shift+T | Stick to the desktop |
| Ctrl+Shift+P | Print |
| Ctrl+Shift+A | Claude Code panel |
| Ctrl+Shift+Del | Move to the Recycle Bin (Ctrl+Del also works outside a text field) |
| Alt+↑, Alt+↓ | Previous or next note |
| Ctrl+T, Ctrl+W | New tab, close tab |
| Ctrl+Tab, Ctrl+Shift+Tab | Next or previous tab |
| Ctrl+PageDown, Ctrl+PageUp | Next or previous page of a book |
| Ctrl+\\, Ctrl+Shift+\\ | Hide or show the sidebar, the note list |
| Ctrl+Shift+L | Light or dark |
| Ctrl+=, Ctrl+-, Ctrl+0 | Zoom in, out, reset |
| Ctrl+, | Settings |

## Where your data lives

Notes has no account and sends nothing anywhere on its own. It uses the network only when you ask it to:
- pushing to and pulling from git remotes you set up;
- a live share on your local network;
- images in a note that point to a web address;
- the Claude Code panel, which runs your own `claude` command.

Your notes are Markdown files in the notes folder, `Documents\Notes` (or `Notes 2` and so on if that name is taken by something else). Each folder in Notes is a folder on disk, a note's tags are in its front matter, and a locked note is an encrypted `.mdlock` file with no readable text in it. Any editor or AI tool can read and change these files while Notes is open; Notes picks up the changes. "Show the notes folder" in the command palette opens it.

The rest is in `%APPDATA%\notes-app\` (the tray's "Open data folder" opens it):

| Path | What it holds |
|---|---|
| `notes.json` | Settings, and what Notes remembers about each note on this computer: where its file is, pins, stickies, reminders, open tabs, and a copy of its text so Notes starts quickly. The files are the real notes; this is rebuilt from them |
| `notes.journal` | The changes saved since `notes.json` was last written, one line each. Notes folds them into `notes.json` when the journal grows, ten minutes after the last fold, and when it quits |
| `backups\` | A copy of `notes.json` at most every 10 minutes; the newest 10 are kept |
| `history\` | The git repository behind Earlier versions |
| `attachments\` | Attached files and voice memos |
| `before-files-<date>\` | A copy of `notes.json` from before Notes moved your notes into the notes folder, kept in case you need to go back |

Files you open and vault files stay where they are; Notes only remembers where they are. Settings › Your data exports every note as JSON and imports Markdown files.

## Development

```
pnpm typecheck   # tsc over the main process and the renderer
pnpm test        # unit tests
pnpm test:ui     # drives the real app with Playwright, in a separate data folder
pnpm test:e2e    # presses the real hotkey with SendKeys: hands off the keyboard while it runs
pnpm test:all    # all four
pnpm shots       # screenshots of the app's screens, with sample notes
```

- **The main process** is TypeScript (`src/*.mts`), which Electron runs directly by stripping the types, with no build step.
- **The page** is TypeScript too (`src/renderer/`), bundled with esbuild into `src/renderer/vendor/`. Run `pnpm build:app` after changing it; a unit test fails while the bundle is stale. `pnpm build` rebuilds every bundle, including the editors.
- **Notices:** `pnpm notices` regenerates `THIRD_PARTY_NOTICES.txt` after a dependency change.

Issues and pull requests are welcome; run `pnpm test:all` before opening one. Please report security problems privately, through the repository's Security tab.

## Licence

MIT, see [LICENSE](LICENSE). Third-party code and fonts are listed in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
