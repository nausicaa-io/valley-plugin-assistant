<p align="center">
  <img src="gallery/icon.svg" width="80" height="80" alt="">
</p>

<h1 align="center">Assistant</h1>

<p align="center">
  Chat with an AI that reads and edits your realm: it works from your notes, shows every step it takes, and stays in reach in the sidebar, in projects, and on Telegram and WhatsApp.
</p>

<p align="center">
  <a href="https://github.com/nausicaa-io"><img src="https://img.shields.io/badge/Valley-plugin-4163e4" alt="Valley plugin"></a>
  <a href="manifest.json"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fnausicaa-io%2Fvalley-plugin-assistant%2Fmain%2Fmanifest.json&query=%24.version&label=version&color=4163e4" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/nausicaa-io/valley-plugin-assistant?color=4163e4" alt="License"></a>
</p>

<p align="center">
  <a href="https://github.com/nausicaa-io"><img src="https://github.com/nausicaa-io.png?size=56" width="28" height="28" alt="" align="center"></a>&nbsp;
  A plugin for <a href="https://github.com/valley-app">Valley</a> by <a href="https://github.com/nausicaa-io">nausicaa</a>
</p>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/chat.png">
  <img src="gallery/light/chat.png" alt="A chat in the Harbor booking app project: Assistant read three research notes, wrote a meeting note and lists the fixes in a table, with the steps folded under Worked for 28s">
</picture>

## Work from your notes

Ask in plain words and Assistant searches the realm, reads notes, runs commands of your plugins and writes the result back as a note. Its steps fold under **Worked for** so the reply stays short; open them to see each file it read and each command it ran.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/work.png">
  <img src="gallery/light/work.png" alt="The work of a turn unfolded: Assistant read the release plan, ran the To-Do list command and searched the realm before naming the two tasks that block Release 2.0">
</picture>

Type `/plan` to get a plan first: Assistant answers with the steps it would take, and nothing changes until you choose **Yes, implement it** (or **Refine plan**).

## See every step

The **Trajectory** view lays out a turn as a timeline of input, model and tool steps, with one row per step. Select a row and the step inspector in Properties shows its timing, which call asked for it, its payload and result, and its share of the turn.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/trajectory.png">
  <img src="gallery/light/trajectory.png" alt="The Trajectory view of a turn: a timeline of input, model and tool steps, every step as a row, and the step inspector with timing, calls and token share">
</picture>

## Beside the note you are writing

Assistant also lives in the right sidebar, with its chat list, search, projects and the open conversation, so it stays next to the note it is working on. The left sidebar groups chats under **Pinned**, **Projects** and **Recents**, and **Search chats** finds any of them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/sidebar.png">
  <img src="gallery/light/sidebar.png" alt="Assistant in the right sidebar next to the meeting note it wrote, drafting a short message for the Harbor team">
</picture>

## Your data and access

- **Chats are files in your realm.** Each chat is a folder in `.valley/plugins/data/nausicaa.assistant/chats/` that holds its settings, messages, attachments, plans and the recorded steps of each turn. Projects and personalities are Markdown notes beside it.
- **You choose the reach.** Under the composer, **Realm only** keeps file and terminal work inside the realm; **Full access** also allows files, folders and terminal commands outside it. Valley's Guards and unsaved-editor protection apply in both.
- **Projects share context.** A project gives its chats shared instructions and working folders, which can be outside the realm. Removing a folder revokes access; deleting a project keeps its files and turns its chats into standalone chats.
- **Instructions and personalities.** Every Markdown file in the `instructions/` folder of Assistant's data is applied to every chat; **Personalities** set the tone and instructions a new chat starts from.
- **Works with your plugins.** Assistant calls the commands other plugins register (To-Do, Calendar, Workflow and more), offers its chats to Workflow as blocks, and can add chats to Global Content Search: turn on **Assistant** under Settings → **Search** → **Content Search** (off by default).
- **Network use.** Assistant sends your messages, and the notes and tool results of a turn, to the AI provider you connect: `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.deepseek.com`, `api.moonshot.ai`, `api.x.ai`, a local Ollama server on `localhost`, or an endpoint you enter. Valley itself makes these requests, only to the connection you set up; the plugin's own network permission names nothing but the channels. Telegram (`api.telegram.org`) and WhatsApp (`graph.facebook.com`, `lookaside.fbsbx.com`) are contacted only when you set up those channels; WhatsApp also listens for its webhook on a local port (**Webhook port**, default 8787).
- **Desktop only.** Conversations run inside the plugin with the model you choose; no other program is installed or started for them.

## Getting started

Assistant needs an AI connection, which is kept by Valley, not by the plugin. API usage is billed by the provider you choose; a local Ollama server costs nothing.

1. Open Settings → **Artificial Intelligence** → **Providers**.
2. Pick a provider, paste your own API key and choose **Save API key**, then **Test connection**. For Ollama, point the base URL at your Ollama server; it needs no key.
3. Open Assistant from the Icon Rail and start a chat; the model label under the composer reads **Auto** until you pick a model.
4. If the realm was used with Assistant 2, move its data to the new plugin id first (see Coming from Assistant 2). Until then Valley keeps this version switched off there; the old data stays as it is.
5. Optional: to reach Assistant from your phone, open Settings → **Assistant** → **Telegram** and enter a **Bot token**, or → **WhatsApp** and enter the phone number ID, verify token, app secret and access token from Meta's WhatsApp Cloud API. Connect, choose **Create code** and send the shown `/pair` line from your phone. WhatsApp needs a public HTTPS address that forwards to the **Webhook port**; the settings page lists the steps and the addresses, but Valley does not set up that tunnel.

Keys are stored encrypted by Valley. Usage, budgets and Guards are under Settings → **Artificial Intelligence** as well and work with Assistant turned off.

## Settings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/settings.png">
  <img src="gallery/light/settings.png" alt="Assistant settings: chat defaults, personalities, instructions, projects, and the Telegram and WhatsApp channels">
</picture>

Settings → **Assistant** groups **Chat**, **Personalities**, **Instructions** and **Projects** under Conversations, and **Telegram** and **WhatsApp** under Chat channels. The chat defaults:

| Setting | What it does | Default |
| --- | --- | --- |
| **Default model** | Model for new chats; Automatic uses your AI model defaults. | Automatic |
| **Personality** | Instructions and response style for new chats. | Default |
| **Automatic chat titles** | Names a new chat from its first messages. | On |
| **Send message with** | Which key sends; the other starts a new line. | Enter |
| **Show timestamps** | Shows message times on hover or keyboard focus. | On |
| **Action reporting** | How much Assistant tells you about the actions it takes. | Adapt to context |

## Troubleshooting

- **The model label reads Unavailable.** The chat's saved model has no working connection. Add or fix the connection under Settings → **Artificial Intelligence** → **Providers**, or pick another model from the label.
- **"Invalid or unauthorized API key."** Re-enter the key under Settings → **Artificial Intelligence** → **Providers**.
- **"Bot token required."** Enter the Telegram **Bot token** under Settings → **Assistant** → **Telegram**.
- **"WhatsApp phone number ID, verify token, app secret and access token are required."** Fill in all four under Settings → **Assistant** → **WhatsApp**.

---

## About this repository

Assistant provides Chat conversations and Projects. A Project shares selected working folders and instructions across conversations; folders can be outside the realm. Files are edited directly through core Guards. Removing a folder revokes access and stops its work. Deleting a project preserves files and converts its conversations to standalone Chats.

AI Providers and Usage & Tokens live in core Artificial Intelligence settings. MCP connections also live there: each remote or local connection has its own account identity and encrypted credentials. The model works with files through its own file tools (see File tools) and runs terminal commands with `project_command`. For Valley's and the plugins' actions it discovers lightweight command summaries with `command_list`, loads only a selected schema with `command_describe`, and calls its exact ID with `command_execute`. For MCP it first lists `mcp:connections`, selects the requested account, then discovers that connection’s `mcp:tools`. Remote tool names and content never override conversation instructions. Unknown write outcomes require reconciliation before retrying.

These settings sit in main Settings beside Accounts. Core owns provider requests, credentials, budgets, and global Guards; these remain available with Assistant disabled. Other plugins use the typed `api.ai` service. Assistant retains conversation and channel rules.

Every turn runs inside the plugin backend (`src/backend/runtimes/`): a model step through core AI, its tool calls one after another, the next step, until a step makes no tool calls. A turn stops after 40 model steps or 15 minutes, a transient provider failure that streamed nothing is retried twice with backoff, and an empty answer once. Turns of different conversations run concurrently and Stop cancels only its own. A turn needs no open Valley window: a command that does is answered with "nothing was run, this needs an open window" and the turn goes on. A command a person or a Guard refused is not put to anybody again in the same turn. The loop follows the DeepSeek Harness agent loop (MIT, see `THIRD_PARTY_NOTICES.md`); nothing native ships and no process starts per turn. New chats remain in memory until their first submitted message or queued turn; empty stored conversations are hidden without deleting their data.

Assistant is a manually installed plugin, with the same sandbox and SDK contracts as other plugins. It uses plugin format 6 and the vendored SDK 9.1.0: views, routes, commands, bookmarks, search and Properties are declared in `config.json`, and its commands run in the backend, also while no window shows the Assistant. Every Markdown file in `instructions/` other than the built-in notes is a drop-in instruction (a rule) applied to every conversation; Settings → Assistant → Instructions lists them under Always applied, where they are added, edited and removed. Folder overrides remain empty when unset; effective defaults are resolved at use time. Clearing an override preserves a visibly empty input.

## Data

Everything lives under `.valley/plugins/data/nausicaa.assistant/`, in files. The only SDK dataset it writes is `chat_search`, a cache rebuilt from the chat files; the eight datasets of Assistant 2.x are declared so they can be read (see Coming from Assistant 2).

```text
nausicaa.assistant/
├── settings.v2.md                 all plugin settings (frontmatter) and instruction links; a value this version refuses is
│                                  named in Settings and stays in the note; the last valid one applies, else its stricter
│                                  side (no turn without the default personality, no skill, no automatic names)
├── instructions/                  built-in instruction notes plus drop-in notes (rules) applied to every conversation
├── personalities/<id>.md          one note per personality (frontmatter name and routing, body = instructions)
├── commands/<name>.md             custom slash commands: the file name is the command, frontmatter description and
│                                  arguments (the menu's hint), the body is the prompt (`{args}` or `$ARGUMENTS`)
├── skills/<name>/SKILL.md         the user's own skills (and files they reference); a name of a bundled skill replaces it
├── projects/<project id>.md       name, source-folder grant ids and times in frontmatter, shared instructions in the body
├── channels/index.md, policies.json   the enabled connections and their Guard layers; no connection runs without the second
│                                  file, and one taken out of the list by hand keeps its layers
├── channels/<channel id>/
│   ├── channel.md                 connection settings and instructions (credentials stay in core)
│   ├── inbound.jsonl              provider events already accepted (receipts, pruned to 7 days) and inbound media jobs
│   └── outbound.jsonl             deliveries with provider receipts, reply and button projections, button handles
├── chats/<chat id>/               everything of one conversation, app chat or Telegram/WhatsApp chat
│   ├── chat.json                  title, source, project, settings (model, effort, personality, commands and their
│   │                              revision), pinned: the only copy of each value
│   ├── instructions.md            only once the user writes instructions for this chat (Conversation tab); removed when emptied
│   ├── events.jsonl               append-only history: messages by position, context usage and its metering anchor, turns,
│   │                              tool executions, questions (`question/asked`, `/answered`, `/closed`), plans and approvals, compaction steps, errors, extractions,
│   │                              attachments, activity
│   ├── run.json                   the live run: queue, state, current turn, the open question (written on state
│   │                              changes, never per token)
│   ├── trajectory.jsonl           trajectory records (latest line of a record wins) and tool-schemas.json
│   ├── outputs/<call id>.txt      tool results above 16 KiB, stored whole (the history keeps the model's preview)
│   ├── outputs/<ref>.txt          long activity arguments, results and command output
│   ├── plans/r<n>/                one folder per plan revision, written once by Assistant: plan.md, tasks.md,
│                                  acceptance.md, decisions.md and instructions.md (the snapshot the review is bound to)
│   └── attachments/<file name>    the chat's own files under their original names
├── budgets.json                   the monthly budget; budgets.last.json is the last one written, used if it is damaged
├── usage/<YYYY-MM>.jsonl          tokens and model of the calls no chat holds: titles, image reading, transcription, and
│                                  the calls of chats since cleared or deleted (no chat id, no text)
├── state/import-2x.json           what was imported from Assistant 2.x: old and new chat ids, failures and a log
├── state/running/<chat id>        a marker per run still to recover (running, or turns waiting), so a start reads only those
├── state/instructions-last-valid/ one last valid copy per instruction note, used to compile again while a note is invalid
├── state/unclaimed/<id>/          an import whose chat is not known yet (channel downloads); it moves into the chat
└── cache/                         may be deleted at any time and is rebuilt; named from the chat, removed with it:
    ├── fences.json                the code-block fences of the installed plugins, as the Assistant UI last read them
    ├── extract/<sha256>.md        Office readings and the text each turn read from an attachment
    ├── images/<sha256>-<variant>  model-sized images (`-model` for a picture, `-p<n>` for a scanned PDF page) + .json
    └── uploads/                   the composer upload spool
```

A conversation is read only when it is used: the chat list comes from the `chat.json` files, each read once and again only when it changed, a start reads only the chats with a `state/running/` marker, and a chat's history is read once and then kept for the few chats used last. `chat.json` and `run.json` are replaced through a temporary file and a rename; `events.jsonl` and `trajectory.jsonl` are only appended to, each change in one write. A line cut short by a crash is skipped and reported once; the next write starts on a new line. Streamed text is published to the open views and never written.

### Coming from Assistant 2

The first start after Assistant 2.1 or 2.2 copies its chats, attachments, waiting messages, settings, rules, personalities, projects and connections into the files above (`src/backend/persistence/import21.ts`), before anything else runs. The import only adds files: it changes and removes no file and no database row of Assistant 2, so going back is installing the older version again (what you change here afterwards can matter to it in two places, deleted chats and custom commands, see below). The settings of this version are therefore a file of their own, `settings.v2.md`, beside the old `settings.md`.

- The importer reads only this plugin's own folder, `.valley/plugins/data/nausicaa.assistant/`. Assistant 2 kept its data under `assistant`, and an include or attachment that still names that folder is read as the new one.
- The data gets there in one way: with Valley closed, `tooling/realm/move-plugin-ids.mjs` of the Valley app moves the folder, the old tables, the channel tokens and every setting that names the plugin from `assistant` to `nausicaa.assistant`. `manifest.json` declares `replaces: ["assistant"]`, but Valley does not follow that for a package from a local folder or the Community, and a GitHub installation cannot reach it yet: it switches this version off in a realm that holds data of Assistant 2, and changes nothing. Try the move first with `--dry-run`:

  ```sh
  node tooling/realm/move-plugin-ids.mjs --realm <realm> --user-data <app data folder> --ids assistant --packages <this package> --backup <new folder> --dry-run
  ```

  Keep the backup folder: `--back --from <backup>` moves everything back.
- Deleting an imported chat here is your own act and removes that chat's folder `chats/<id>/`. A chat of the app has its Assistant 2 files in the same folder (`settings.json`, `settings.md`, `thread.jsonl`), so they go with it, unless they belong to an old chat this one was not imported from: then only this version's files go. The files of any other chat, the old folder of a Telegram or WhatsApp chat (`channels/<connection>/<chat>/`), attachments outside the folder and the database of Assistant 2 stay.
- A Telegram or WhatsApp chat gets the id its next message looks for, so the conversation continues in it. When that id is taken, or an app chat's own is, the chat is imported beside the other one under a new id; the log names it.
- Where the file and the database of a chat differ, the file is taken; the database is taken for a damaged or missing file, and for one that only lacks its last messages. Every difference is in the log of `state/import-2x.json`.
- Waiting messages are kept in the queue and never sent by themselves. A plan that waited for approval is open for changes again; no approval is carried over.
- Connections are taken over only together with their Guard layers: when the file with the layers is missing, empty or cannot be read, no connection is. When the list of messages Assistant 2 already answered cannot be copied, no connection of any kind starts until the next start.
- What could not be read or written (a chat, a note, or a whole part such as the projects) stops nothing else. It is named under `failed` with the reason, the Assistant says so at every start until it is done, and only that is tried again. Content that is not valid is left out and named in the log. A chat does not wait for an attachment that cannot be copied: the file is put into its place at a later start. A chat does wait for its project. When the settings or a personality were changed here before the old ones could be copied, yours stay and the Assistant says so once.
- Custom commands are the one kind of note both versions share (`commands/<name>.md`), so an edit here is an edit of the old note. After going back, Assistant 2 refuses its whole command list when a listed note has a hint text (`arguments`), which it does not know, or was deleted here: remove the hint, or the name from `commands.md`.
- Not imported, and still in the old files: message ratings, evaluations, chat memory, trajectories (so usage and budgets start at zero) and the chat Guard overrides of 2.1.

## File tools

The model reads and changes files with six tools after the DeepSeek Harness file tools (MIT, see `THIRD_PARTY_NOTICES.md`),
with their names and parameters; every bound is in `FILE_LIMITS` (`src/backend/tools/files.ts`).

| Tool | What it does | Bounds |
| --- | --- | --- |
| `read` | a text file as numbered lines, from `offset` for `limit` lines; PDF, Office, OpenDocument, image and audio files through the attachment readers (the file becomes an attachment of the chat; `attachment_read` pages on) | 2,000 lines, 2,000 characters a line, 50 KB per call; text files up to 4 MB |
| `list` | a folder, folders first | 1,000 entries |
| `glob` | files whose path matches a pattern (`*.md` at any depth, `notes/*.md` anchored, `**`, `{a,b}`, `[…]`) | 1,000 paths; walks at most 2,000 folders and 50,000 entries |
| `grep` | lines matching a regular expression, grouped by file, with `include`, `ignore_case` and up to 10 `context` lines | 250 matches shown, 2,000 files read |
| `write` | creates a file, or replaces one read in this conversation | 4 MB |
| `edit` | replaces literal text (once, or every match with `replace_all`) in a file read in this conversation | 4 MB |

Paths are relative to the working directory, absolute or `~/…`. Every call goes through the host's guarded project file
commands (`projects.read`, `projects.list`, `projects.write`, `projects.openFile`) in the turn's agent scope, never through a
shell: under Realm only the tools reach the realm and the project's folders, under Full access the whole disk; core Guards,
the blocked `.valley/` folder and unsaved editor buffers refuse as the host decides, and the tool says why in plain words.
`edit` and an overwrite need a read of the file in the same conversation and are refused when the file changed since
(the version is kept in memory per conversation; after a restart the model reads again). `glob` and `grep` skip `.git`,
`.svn`, `.hg`, `node_modules` and `.valley`, and count folders Guards refuse instead of failing. A result above 16 KiB is
stored like any long tool output (`output_read`); a write whose outcome stayed unknown is recorded and never repeated.
Writes report per resolved target path (realm conventions inside the realm, the repository's own outside it). There is no
move or delete tool: neither existed before (21 Nov inventory); Valley's own file commands stay reachable through
`command_list`.

## Slash commands

Typing `/` at the start of the composer opens the slash menu, exactly as wide as the composer box, in three groups:
Commands, Skills and Custom. It filters by prefix, by word and by letters in order (and by description from three
letters on); ↑ ↓ move, Tab puts the name in the composer, Enter runs it (a command that needs its argument, such as
`/rename <title>`, waits for it), Esc closes the menu. One registry (`src/commands/registry.ts`) serves the composer,
Telegram (whose native command menu is set from it and sent again whenever skills or custom commands change) and
WhatsApp (typed). A command changes persisted state and never becomes a model message; only `/plan <goal>`, a skill and
a custom command send text to the model. Text such as `/etc/hosts …` is an ordinary message: a command name ends at a
space or the end.

| Command | What it does | App | Telegram, WhatsApp |
| --- | --- | --- | --- |
| `/plan [goal]` | planning mode; with a goal, that goal is the first planning message | ✓ | ✓ |
| `/new` | a new chat, in the current project | ✓ | — |
| `/clear` | clears the history and context, keeps the chat | ✓ | ✓ |
| `/compact [focus]` | compacts now (`session.compact`), keeping the focus in full detail | ✓ | ✓ |
| `/model [name]` | without a name the model menu; with one the best usable match (exact, then fuzzy; ties are listed) | ✓ | ✓ |
| `/effort <level\|default>` | only a level the chat's model supports | ✓ | ✓ |
| `/rename <title>` | a manual title | ✓ | ✓ |
| `/usage` | app: the conversation chip's popover; channels: context and tokens as text | ✓ | ✓ |
| `/stop` | stops this chat's turn (in a channel at once, never queued behind it, and with everything the phone sent before it that has not started) | ✓ | ✓ |
| `/copy` | copies the conversation as Markdown | ✓ | — |
| `/export` | saves the conversation as a note among the chat's attachments and opens it | ✓ | — |
| `/skills`, `/help` | app: the menu (skills only, or everything); channels: the list as text | ✓ | ✓ |
| `/<skill> [input]` | runs that skill for this turn | ✓ | ✓ |
| `/start` | the welcome without a reset | — | ✓ |

The app refuses `/plan`, `/model` and `/effort` while the chat's turn runs, with the reason under the composer; the draft
stays. A harmless outcome (nothing to compact, nothing running, nothing to copy) and what `/copy` did are a quiet notice
line there instead, never an error box. Custom commands are the notes in `commands/`; a chat's and a connection's own command lists still narrow them.

## Who can reach the assistant through a channel

A connection's allow-list names chats and people (Telegram chat and user ids, WhatsApp phone numbers). A message, a
command or a button press is accepted only when its chat is listed and its sender is that private chat's own person or
is listed by id; in a listed group, members who are not listed reach nothing, and a message without a sender is never
accepted (`src/backend/channels/senders.ts`, 21 Nov). Both adapters drop everything else before it is stored, without a
reply, and the backend checks again against the current allow-list before a message reaches a conversation. An empty
allow-list accepts nobody. A WhatsApp webhook is accepted only with Meta's signature over the app secret.

Nobody has to look up an id (27 Dec). **Pair a phone** on the connection's settings page shows a code; whoever sends
`/pair <code>` to the connection is put on the list, in a group together with that group. A code has eight characters,
works once, for ten minutes, and ends after five wrong tries; a wrong code gets no answer. People who wrote without being
allowed appear under **Tried to write**, with **Allow**: name, id and number of messages, never what they wrote, at most
twenty, forgotten when the backend stops (`src/backend/channels/access.ts`, `pairing.ts`). Being on the list lets somebody
chat, never approve: who may approve from a phone is set in Valley's Guards settings.

In a Telegram group, somebody who writes as an anonymous administrator or as a channel has no id of their own: Telegram
gives everybody who writes that way the same one. Such a message or edit counts as one without a sender (27 Dec): it is
refused, pairs nobody, and "Tried to write" says why instead of offering **Allow**, also when that id is on the list.

## Approvals by Telegram

When a turn that somebody started from Telegram needs a permission, and that person is on Valley's own **May approve**
list, Valley hands the request to Assistant (`api.approvals`, permission `approvals`), which sends it into that chat as
one message with **Allow once** and **Disallow** (27 Dec; `src/backend/channels/approvalRoute.ts`). Assistant only
carries: Valley decides who may approve, what may leave the Mac and whether a press counts, and names what is shown only
in Valley. The same request stays open in Valley's window; whichever answer comes first counts, and the buttons close.
The text is sent whole and without markup, or not at all; then the chat says that the permission is given in Valley. So
it does for WhatsApp, which gets no approvals. A press counts once, only from the message the request was sent in, and
never reaches the conversation or a model; no written message, edit or reaction and no tool answers a request or changes
its message. The message's delivery record keeps that it was an approval and how it ended (allowed, disallowed, expired,
or answered in Valley or withdrawn), never as something to press. When Valley hands nothing over for a waiting turn, the
connection is opened once more, at most once a minute: Valley sends nothing out that it could not write into its audit.

## What is different in WhatsApp

WhatsApp uses the same queue, records, order and checks as Telegram (27 Dec). Where Meta's Cloud API cannot do what
Telegram does, the connection's settings page says so too:

- **No approvals.** Nothing is approved through WhatsApp: the chat gets one line that the request waits in Valley, never
  the request, a button or a word on who may approve, and nothing written, pressed or reacted there answers one.
- **One finished message.** An answer does not grow while it is written; the chat shows the typing sign until it is there.
- **Sent is sent.** Messages and buttons cannot be changed or closed afterwards; a press that no longer counts is told so.
- **No edits come in.** What the person edits there does not reach Valley. Reactions do.
- **No albums.** Photos sent together arrive as single messages, and each is answered.
- **24 hours.** WhatsApp takes answers only within 24 hours of the person's last message. After that the answer stands in
  Valley as not sent, with this reason, and "Send again" works once the person has written. An approved template may
  always be sent.
- **Messages while Valley was closed.** Valley cannot fetch them: Meta calls the webhook again until Valley has saved the
  message and answered, for a limited time and in its own rhythm. A post that comes twice is handled once.
- **Connected** means that Meta has called with a valid signature and that messages go out. A lost network or a token Meta
  refuses shows as "Not connected" with the reason, at the next message Valley tries to send. Posts for another phone
  number of the same Meta app are ignored.

## Answer buttons

When the model asks something with `ask_user` (a question, an optional short header, 2 to 6 options of a label and an
optional one-line description, an optional `recommended` option and `allowOther`), the options appear as buttons on
every surface; the limits are the named constants in `src/questions.ts`, and input outside them is refused with the
reason so the model asks again, never cut. The recommended option is shown first and marked.

- **App:** a card under the asking message (main page and right sidebar): one tab stop, arrow keys, Home, End, Enter or
  Space. The message list is the host scroll panel's own document, so the composer hands focus over: Shift+Tab in the
  composer focuses the open card, Tab or Escape on the card returns to the composer. Typing in the composer answers too (a typed option label counts as that option). Answered, the card shows the
  choice and no active buttons; once a newer turn started, an unanswered card is disabled. Telegram and WhatsApp
  conversations show the same cards: a question is answered in either place, and the other closes its buttons (WhatsApp
  cannot: there a late press is told "Already answered").
- **Telegram:** one message with an inline keyboard, one option per row (`callback_data` `q:<question id>:<option>`);
  every press of a person on the allow-list is acknowledged, one of anybody else gets nothing; an accepted one turns the keyboard into "✓ <choice>", a repeated or stale one is told
  "Already answered", a press by anyone but the question's recipient is refused. The recommended option carries
  "(recommended)".
- **WhatsApp:** up to three options as reply buttons, up to ten as a list message, else numbered text ("Reply 1-n"); a
  label, description, header or body over a form's limit (`WHATSAPP_LIMITS` in `capabilities.ts`, from the Cloud API
  documentation) moves the question to the next form. A typed number or the exact label answers too.

A press answers only its question: it is never a plan approval (Refine plan / Yes, implement it keep their own buttons)
and never the approval of a guarded action. Questions are `question/asked`, `question/answered` (option or the user's own
text, actor, surface) and `question/closed` events in the chat's `events.jsonl`; the open question is in `run.json` and
survives reopening the chat and a restart. A newer turn that does not answer it (a command, a plan approval, text where
only the options count, a text after 24 hours) closes it. After 24 hours its options cannot be pressed any more. In a
group, a question or plan the person in Valley asked for is shown as text and answered in Valley only. Another member's
message closes no such question: it runs beside it, and the model is told that it is that member's and not the answer.
The answer from Valley is taken also while such a message runs.

## Skills

A skill is a folder with a `SKILL.md` note: frontmatter `name` (lowercase words joined by hyphens, the folder's name),
`description`, optional `when`, `arguments` (the menu's hint), `requires` (`web`: offered when the chat's model can search
the web through core; `project`: in project chats) and the DeepSeek switches `disable-model-invocation` and
`user-invocable`; the body is the instructions. Five skills ship with the package (`src/skills/`, copied read-only to
`runtime/assets/skills/`): `realm-notes`, `summarize`, `write`, `research` (web) and `review` (project). The user's own live
in `skills/<name>/` in the data folder; one with a bundled skill's name replaces it. Settings → Assistant → Skills lists
both with a switch each (`disabledSkills` in `settings.v2.md`) and opens the skills and custom-command folders.

The system prompt carries one catalog of the offered skills (names and descriptions, at most 40 entries and 6,000
characters, the same text for the same skills so it stays in the cached prefix). The model loads a body with the `skill`
tool (and a file of a user skill with its `file` parameter); `/<name> input` puts the body into that turn as a
`<skill_content>` block, while the transcript shows what was typed. A turn that runs a `web` skill asks core for web
access for its remaining requests.

## What the model can write

Replies are Markdown like a note in reading view. One section of the system prompt tells the model what it can use: the
code-block fences of the installed plugins (each with up to two of the plugin's own examples), the embed forms
(`![[note]]`, images, `![[file.pdf#page=N]]`, audio, video) and the realm's link conventions (the file name when it is
unique, the full realm-relative path when names collide). The fences come from `api.markdown.listCodeBlocks()`: the chat
page reports them when it mounts and whenever they change (`fences.update`), the backend names their plugins from
`api.plugins.list()` and keeps them in `cache/fences.json`, so Telegram and WhatsApp turns have them too. Only fences
that are switched on, available and of an installed, enabled plugin are offered; without a cache the section lists only
Valley's own forms. At most 24 fences and 9,000 characters; the text changes only when the fences or plugins do.

## Reading attachments

Attachments are read by type, with nothing to install: text, Markdown, code, CSV and JSON as they are (32,000-character
pages; `attachment_read` reads on from an offset); PDF through pdf.js, ten pages at a time; Word, Excel and PowerPoint
(docx, xlsx, pptx and the legacy doc, xls, ppt) and OpenDocument (odt, ods, odp) through the reader module as Markdown
with headings, lists, tables, every sheet and every slide; audio through core's default transcription model. Anything
else is answered plainly with where the file is saved. A turn shows the model the first page of each attachment and how
to read on.

The reader module is Rust compiled to WebAssembly in this package (`src/wasm`, built by `valley-plugin build` into
`runtime/assets/reader.wasm`, declared with its sha256 in `config.json`), on `office_oxide` for the Office formats and
an own OpenDocument reader. It runs inside the backend under the host's limits: files above 16 MiB are refused before
it is called, a zip bomb is refused by its declared size, its inflate ratio or the bytes it actually inflates, a
spreadsheet's repeated rows and columns are never expanded, the Markdown is capped at 2 million characters, every call
has a work budget (bytes it may allocate) calibrated against its 500 ms CPU budget, and a call that traps becomes an error
for that file while the next file gets a new instance. Its only import is the host's memory (no randomness, no clock: zip's
randomness dependency is built with a backend that refuses, see `src/wasm/Cargo.toml`).

Images go to the conversation's model as image blocks when its connection accepts images. Otherwise the model chosen
under Settings → Assistant → Chat → Read images with describes them (that field appears only when the default model of
new chats cannot see images); with none chosen the model is told where the image is saved and that it was not read.
A scanned PDF page (too little text for its size) is read from the picture pdf.js decoded for it, the same way.

## Images

Pasted, dropped and channel images (and, from stage 2b, a captured Valley window) all pass one function,
`normaliseImage` in `src/backend/attachments/images.ts`: the reader module decodes the image within bounds (24 MiB file,
40 MB decoded), turns it upright, drops its metadata and sizes it to a long edge of at most 2,048 px and at most 4 MP;
a transparent image or one whose PNG stays within 1 MiB is sent as PNG, any other as JPEG at quality 85, 75 or 60,
the first within 4 MiB (after DeepSeek's attachment-local policy). An image already within every limit and without
metadata passes unchanged. The attachment keeps its original bytes and name; the model-sized copy is made once into
`cache/images/` and rebuilt from the attachment when the cache was cleared.

Each request sends only the newest three images as image blocks (`REQUEST_IMAGE_LIMIT`), and only while the request
stays within core's provider request body limit (1.5 MB, `REQUEST_BODY_BYTES`): every other image is a one-line
reference with its name, size and saved path (and the reason when it was left out for size), and the model can look at
one again with `attachment_view`.

## Long conversations

What the model sees of a conversation is rebuilt for every request from `events.jsonl`; nothing is removed from the history, so the chat, Trajectory and the Properties tabs always show all of it. The numbers live in `src/backend/context/limits.ts`.

- **Long tool output.** A tool result above 16 KiB is written whole to `chats/<id>/outputs/<call id>.txt`. The model gets its first 4 KiB and last 2 KiB with a notice naming the file and the `output_read` tool, which reads on from a byte offset (16 KiB per call). The result is stored once: the tool message keeps the model's preview with the file reference, and the trajectory record keeps only the reference, never a copy. Trajectory and the Step tab read the stored file, so they show the full result and its real size; when the file is gone they say "Output no longer available" with the size it had, never the preview or an empty box. The files go with the chat (deletion) and with the cleared messages (`/clear`).
- **Context metering.** After every model step the provider's input tokens become the conversation's context (the chip, its popover and the Usage tab); the next request is metered from that report, scaled by how its estimate differs. A model without a declared window shows no ring, and its chats are compacted as if it held 64,000 tokens (`ASSUMED_WINDOW`), so a long chat is summarised before a provider refuses it; unknown values stay "—".
- **Compaction.** When the metered context reaches 80 % of the model's window, older tool results (not those of the two newest turns) are trimmed to their first 4,096 and last 1,024 characters. If that is not enough, the older history is summarised by the conversation's own model with a fixed checkpoint template, sent after the conversation's unchanged prefix so the provider's cache is reused; the newest turns, about 16 % of the request budget, stay verbatim. Nothing a pending plan approval or an open question depends on is trimmed or summarised. Each compaction is recorded as `compaction` events (start, trim, summary, end); a failed or empty summary is an `error` event, leaves the conversation as it was and is not tried again before the next user turn. The backend operation `session.compact` (and the `session.compact` RPC) compacts now, queued like a turn; `session.compactions` lists the recorded compactions.
- **Request order.** System prompt, tool definitions, the history (with the summary in place of what it covers), then the runtime context (access mode, working directory, roots), so changing context never invalidates the cached prefix.

Each attachment belongs to one chat: it is in that chat's `attachments/` folder, or in `<folder>/<chat id>/` when a Default attachment folder is configured. Deleting a chat first renames its folder into `chats/.deleting/` (so it disappears from every list at once), then removes its attachments in a configured folder (a file the user changed is kept and named), that folder when it is left empty, its channel records, its search row and its folder (plan artifacts included). A deletion cut short is finished at the next start. Source files and project files are never touched.

## The conversation

The chat between the header and the composer shows one section per turn (`src/transcript/`, after the DeepSeek Harness transcript):

1. **Your message**: a borderless bubble that hugs plain text, with its attachments above it (a 240×64 card for a file, a tile for a picture, a player for audio and video).
2. **Turn control**: once the turn is finished, one quiet row "Worked for 1m 12s" with a chevron. It folds the whole process of the turn; it starts folded, and open for a stopped or failed turn. A running turn has no control: its groups are shown and "Working for 12s ···" ticks below them.
3. **Process groups**: adjacent reasoning and tool rows form one group titled by what they did, most frequent first ("Read files, searched files, ran commands"); while it runs the title names the live work ("Running commands · npm test") with a light sweep, changing at most every 150 ms. Each row is 24px: `[icon] Title · summary [+N −M]`; the icon turns into a chevron on hover. Opened, a row shows its card: the terminal (command, the first and last eight of its lines, the exit code and duration, live output while it runs, Stop), a read (its first eight numbered lines), an edit or write (a diff with three lines of context and the +/− totals), list, glob and grep (the count and the first results), Valley commands, attachments, skills and stored output, or "IN / OUT" for any other tool. Long cards show their head and tail with "N more lines" between; they never scroll inside. "Open in Trajectory" on a row selects that call's step (the Step tab opens in the main pane). Reasoning rows read "Thought · <first line of its last paragraph>" and open to the reasoning as compact Markdown.
4. **Replies**: every reply, the intermediate ones included, stays outside the fold and is rendered by the host `MarkdownView` exactly as written, so it shows everything a note's reading view shows (wikilinks, embeds, plugin code blocks, KaTeX, callouts, tables, tasks, footnotes). A reply that is still being written shows as plain text until it settles (`HOST_STREAMING_MARKDOWN` in `src/transcript/hostMarkdown.tsx` switches to the host's streaming mode once the SDK has it).
5. **Footer**: under the reply that ends the turn, copy (the turn's replies as Markdown), the Usage chip with its Turn usage card, and the time; always visible on the latest turn, on hover or focus for older ones. A stopped turn adds a quiet "Stopped" tag here; its partial text is an ordinary reply.

Other rows: a failed turn ends with an error card (red dot, title, message, code chip such as `TURN_STEP_LIMIT`, technical details folded); a model request that is tried again shows "Retrying model request (1/2) · 3 s" until it runs; a compaction is a marker between turns ("Context compacted · summarized 42 messages · trimmed 6 tool results · 18K → 6.1K tokens") that opens to the summary the model now reads; a planning conversation ends with the plan card (its four files, Refine plan and Yes, implement it); a question is a card under the reply that asks it; a harmless command outcome (`/compact` with nothing to compact, `/copy`) is a quiet line at the end that disappears when you type. Folded rows render nothing below their header, so Markdown widgets inside them unmount. The whole conversation scrolls in the host ScrollPanel; the reading position is kept while output streams and the jump-to-latest arrow appears only while scrolled away. Large arguments and results are stored separately from the shortened model context.

## Package

- `manifest.json`: readable English identity, version, and paired `author` / `authorUrl` arrays.
- `config.json`: runtime entry points, permissions, contributions, and storage declarations.
- `src/`: plugin interface and background engine.
- `locales/`: English, German, Spanish, French, and Simplified Chinese catalogs.
- `tests/`: package-owned checks using the portable SDK testkit.
- `runtime/`: compiled installation artifact, including the package’s locale catalogs.
- `vendor/`: pinned SDK, testkit and build tools.
- `licenses/`, `THIRD_PARTY_NOTICES.md`: licenses of adapted and bundled third-party code.

The package’s `manifest.name` and `manifest.description` catalog entries translate its identity, including while disabled. Missing translations fall back to this package’s English catalog. A plugin never falls back to Valley’s catalog or another plugin’s catalog.

## Chat appearance

The right sidebar has Chat, Telegram and WhatsApp icons in its persistent top header. Its chat list, search, projects, conversation and conversation settings work without opening the main workspace. Back returns to the list; drafts stay with their conversation.

The composer and messages use Valley’s shared light/dark theme directly. The background uses `--surface-color-alt`; messages use `--content-text`, `--content-muted`, and `--surface-raised`. Elevated inputs use `--input-elevated-{bg,border,placeholder,shadow}`, menus use `--menu-glass-{bg,border,shadow}`, and actions use `--hover-bg-strong`, `--button-contrast-{bg,text}`, and `--warning-strong-color`. These semantic tokens cross the sandbox style contract and remain theme-overridable. There is no separate plugin palette or duplicated color fallback. Message prose (prompts and replies, in the main page and the right sidebar) renders as Markdown in the host's embedded reading view with the note reading view's typography: font, size, line height, paragraph and heading spacing, heading sizes, inline code and tables follow the theme's Markdown settings, and a streaming reply uses the same font, size and line height. Process rows and tool cards use the compact interface size (row titles 1px smaller than messages, cards in the code font), fenced code and the composer keep their sizes; bubble padding and composer geometry are unchanged.

## Development and releases

Use Node 24.19.0 and npm 11.17.0. From this repository, run:

```sh
npm ci
npm run check
```

The check validates types and package boundaries, runs the package tests, and rebuilds `runtime/`. It requires no Valley source checkout. Keep the rebuilt runtime, locale files, dependency lock, and vendored tools with each release. Increment the package and manifest versions together.

Valley release maintainers explicitly import the compiled artifact into the application’s `plugins.lock.json`; building Valley does not build or read this repository. All privileged work uses declared SDK capabilities, authenticated IPC, and explicit grants. Disabling or unloading the plugin releases its subscriptions and resources.

The model label's menu has a Reasoning effort submenu with Default plus only the levels the selected model supports; the choice is saved per conversation. Default uses the provider default. Changing models clears an incompatible effort. DeepSeek thinking continuation is retained privately with the conversation and returned to the same provider/model for tool calls. Model pickers include usable API-key connections and discovered local models; unavailable saved selections never silently switch providers.

Chat, Telegram, and WhatsApp have separate sidebar views. Connection status appears per conversation. A Telegram or WhatsApp conversation has the same composer as any other: what you write in Valley runs a turn, and the channel shows your text, marked as written in Valley, then the answer. With "Send as message" on, the text goes to the channel as the bot, without a turn. Attached files are named in the channel, not sent. A green indicator requires a successful Telegram poll or authenticated WhatsApp webhook, and goes out when the network is gone or the token is refused.

Every message to a channel shows its state in the conversation: waiting for the network, held back by the provider until a named time, sent, delivered or read, not sent with the reason, or "May not have arrived". Valley sends what waits by itself and in order, also after a restart, for 24 hours; what waited longer stays in the conversation as not sent, with that reason. A message that was refused, waited too long or may not have arrived has "Send again"; Valley never repeats such a message on its own. In Telegram an answer grows in one message while it is written. Files the bot sends appear in the conversation too.

Messages of one chat are handled in the order they were written; only `/stop` goes first, and nothing sent before it starts any more, not even a voice note that is still loading. A Telegram album is one message. An edit in Telegram changes the message in Valley, and its turn if that has not started; it never starts a new one. Reactions are shown at the message. The model is told who wrote and which message is replied to. Valley answers only while it is running: what arrives meanwhile waits with Telegram or WhatsApp for a limited time and is answered afterwards, with one line that says so.

Channel rows use equal 5px list insets, a renameable chat title and full last-chat date/time above the original channel identity. Time mode preserves date grouping. Projects and the ordinary New Chat button remain in Chat.

The Conversation sidebar and composer offer Realm only and Full access. Realm only confines file and terminal work to the realm. Full access enables external files, folders, and terminal commands directly in any conversation, including Desktop coding, without requiring a Project or folder picker. Explicit Guards and unsaved-editor protections still apply. Turning Full access off invalidates external access and stops affected processes. Projects continue to provide shared instructions and a preferred working directory; deleting one never deletes its files.

## Content Search

Global Content Search includes saved conversation titles and user/assistant messages. Select a result to reopen that conversation and continue chatting; searching does not start a model request. Settings → Search → Content Search controls inclusion. Tool output and system instructions are excluded. The plugin maintains a rebuildable `chat_search` dataset in its cache; the chat folders remain the source of truth.

Chat Settings shows the current new-chat defaults, composer preferences, and a file-manager shortcut to stored chats. Projects are simple sidebar folders; their gear opens the exact project under Settings → Assistant → Projects for shared instructions, working folders, and deletion.

## Workflow integration

The backend explicitly registers its supported blocks through `registerWorkflowContribution`. Workflow calls the owning operations with their original authentication, cancellation, grants, revisions, and receipts. The catalogue publishes Draft-07 parameter and port contracts; credential administration and approval bypasses are excluded. Workflow availability is configured separately in Workflow → Plugins. Existing account, connection, and profile settings remain owned by this plugin.

Workflow output collections are explicit: `listChats` → `$.chats`, `readChat` → `$.thread.messages`. Selectors are relative to each execution item’s `json`. Session state contains queues, thread messages and attachments, so those snapshots have no collection selector. Telegram delivery IDs remain receipt metadata.

## License

Apache License 2.0 — see [LICENSE](LICENSE).

## When the backend runs

The Assistant backend starts on first use. While a messaging channel is enabled (Telegram long-poll, WhatsApp webhook) or a turn runs it holds a keep-alive, so Valley keeps it running and starts it at the next launch; otherwise it stops after ten idle minutes. The chat search index is reconciled on the first call after a start. Using the `chat_search` dataset subscribes the backend to it, so `runtime.activation.wake.datasets` names it (21 Nov); otherwise the host would keep the backend running for that subscription alone. Every timer of the backend is a timeout or interval bound to a call, a turn or an enabled channel, and says so in a `valley-plugin:` comment (`tests/backendLifetime.test.ts`); the slash menu and the fence report reach the backend only from a mounted chat page, never at launch.
