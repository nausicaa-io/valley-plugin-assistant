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

- **Chats are files in your realm.** Each chat is a folder in `.valley/plugins/data/assistant/chats/` with its settings and a `thread.jsonl` of messages; attachments go to `attachment/<chat id>/` beside it. Projects and the recorded steps of each turn are Assistant datasets.
- **You choose the reach.** Under the composer, **Realm only** keeps file and terminal work inside the realm; **Full access** also allows files, folders and terminal commands outside it. Valley's Guards and unsaved-editor protection apply in both.
- **Projects share context.** A project gives its chats shared instructions and working folders, which can be outside the realm. Removing a folder revokes access; deleting a project keeps its files and turns its chats into standalone chats.
- **Instructions and personalities.** Every Markdown file in the `instructions/` folder of Assistant's data is applied to every chat; **Personalities** set the tone and instructions a new chat starts from.
- **Works with your plugins.** Assistant calls the commands other plugins register (To-Do, Calendar, Workflow and more), offers its chats to Workflow as blocks, and can add chats to Global Content Search: turn on **Assistant** under Settings → **Search** → **Content Search** (off by default).
- **Network use.** Assistant sends your messages, and the notes and tool results of a turn, to the AI provider you connect: `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.deepseek.com`, `api.moonshot.ai`, `api.x.ai`, a local Ollama server on `localhost`, or an endpoint you enter. Telegram (`api.telegram.org`) and WhatsApp (`graph.facebook.com`, `lookaside.fbsbx.com`) are contacted only when you set up those channels; WhatsApp also listens for its webhook on a local port (**Webhook port**, default 8787).
- **Desktop only.** Conversations run in a DeepSeek-based agent runtime bundled with the plugin, with the model you choose, on Macs with Apple Silicon or Intel. Voice is not available yet.

## Getting started

Assistant needs an AI connection, which is kept by Valley, not by the plugin. API usage is billed by the provider you choose; a local Ollama server costs nothing.

1. Open Settings → **Artificial Intelligence** → **Providers**.
2. Pick a provider, paste your own API key and choose **Save API key**, then **Test connection**. For Ollama, point the base URL at your Ollama server; it needs no key.
3. Open Assistant from the Icon Rail and start a chat; the model label under the composer reads **Auto** until you pick a model.
4. Optional: to reach Assistant from your phone, open Settings → **Assistant** → **Telegram** and enter a **Bot token**, or → **WhatsApp** and enter the phone number ID, verify token, app secret and access token from Meta's WhatsApp Cloud API. WhatsApp needs a public HTTPS address that forwards to the **Webhook port**; Valley does not set up that tunnel.

Keys are stored encrypted by Valley. Usage, budgets and Guards are under Settings → **Artificial Intelligence** as well and work with Assistant turned off.

## Settings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="gallery/dark/settings.png">
  <img src="gallery/light/settings.png" alt="Assistant settings: chat defaults, personalities, instructions, projects, and the Telegram and WhatsApp channels">
</picture>

Settings → **Assistant** groups **Chat**, **Personalities**, **Instructions** and **Projects** under Conversations, and **Voice**, **Telegram** and **WhatsApp** under Voice and channels. The chat defaults:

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

Providers and Usage & tokens live in core Settings → Artificial Intelligence. MCP connections also live there: each remote or local connection has its own account identity and encrypted credentials. Assistant discovers lightweight command summaries with `command_list`, loads only a selected schema with `command_describe`, and calls its exact ID with `command_execute`. For MCP it first lists `mcp:connections`, selects the requested account, then discovers that connection’s `mcp:tools`. Remote tool names and content never override conversation instructions. Unknown write outcomes require reconciliation before retrying.

These settings sit in main Settings beside Accounts. Core owns provider requests, credentials, budgets, and global Guards; these remain available with Assistant disabled. Other plugins use the typed `api.ai` service. Assistant retains conversation and channel rules.

Every conversation uses the bundled DeepSeek-based coding harness with its selected model. Saved older harness selections do not change execution. New chats remain in memory until their first submitted message or queued turn; empty stored conversations are hidden without deleting their data. Native runtimes are available on supported Macs; every turn starts an isolated session reconstructed from retained history. Runtime-specific adapters live in this package and use core transport and guarded execution.

Assistant is an external plugin, with the same sandbox and SDK contracts as other plugins. It uses manifest API 5, SDK 8.1.0 and plugin tools 6.0.0. Its data lives under `.valley/plugins/data/assistant/`: `attachment/`, `chats/`, `channels/`, `personalities/`, `evaluations/`, and `harnesses/`. Messages, memory, and tool activity use JSONL. Every Markdown file in `instructions/` other than the built-in notes (and the pre-rename `vault.md`) is a drop-in instruction applied to every conversation; Settings → Assistant → Instructions lists them under Always applied, where they are added, edited and removed. Folder overrides remain empty when unset; effective defaults are resolved at use time. Clearing an override preserves a visibly empty input.

Uploads, pasted files, and messaging attachments share ownership and reference records. Each chat keeps its attachments in its own folder, `attachment/<chat id>/` (inside a configured attachment folder when one is set), created when the chat is saved; media imported before its chat is known, such as channel downloads, moves there when the chat first references it. Deleting a chat stops processes and removes its records, unshared owned attachments and its attachment folder, including unsent drafts; a folder stays while another chat still references a file in it. Source files, uncertain legacy attachments, project files, and modified attachments are preserved. Failed cleanup resumes at startup and reports its errors.

Each turn groups intermediate commentary and tool work in one collapsed stopwatch section with elapsed time and a scrollable timeline. Expanding it retains nested calls, approvals, failures, commands, stdout/stderr, exit status, file diffs, and paged redacted output. Final replies have one copy action and optional timestamps on hover or keyboard focus. Large arguments and results are stored separately from the shortened model context.

Native builds cover macOS Apple Silicon and Intel. `vendor/native/manifest.json` records the pinned sources and SHA-256 for every runtime artifact. DeepSeek uses commit `477b4f420553e8a52c2fbccc464d7561b239c443` with bundled Node 24.19.0. Only this runtime and its dependencies ship. Its small stdio adapter delegates model requests and tool effects to Valley: the command bus, guarded file operations, selected project folders, and terminal commands remain the integration points. Evaluation harnesses stay separate.

Licenses, dependency notices, and source provenance ship in `runtime/assets/native/`. Rebuild DeepSeek with `npm ci --ignore-scripts --prefix vendor/native/build` and `node vendor/native/build/deepseek.mjs /path/to/pinned/source`. After replacing binaries, run `node vendor/native/build/package.mjs`; the plugin build verifies these hashes before copying artifacts.

The compatibility `valley.text-embeddings` v1/v2 services forward to core AI. V2 includes a connection/endpoint source hash and optional model revision. Ollama revisions use its model digest; OpenAI revisions are unknown. Callers may require an expected identity to detect connection or digest changes around a request.

## Installation

Assistant is installed from its GitHub repository. In Valley, open Settings → **Plugins** → **GitHub**, choose **Add plugin**, paste `https://github.com/nausicaa-io/valley-plugin-assistant` into **Repository URL** and choose **Check repository**. Pick a branch under **Branch** (normally `main`) and choose **Install**. The repository includes the compiled plugin and its bundled runtime, so installation needs neither Git nor npm. Updates and branch changes are applied only when you choose them on the plugin's detail page; **Remove installation** keeps your chats and settings. Once Assistant is listed in the Valley Community marketplace, it can also be installed from Settings → **Plugins** → **Community** with **Search community**.

## Subscription monitor

Subscription allowance and activity are no longer part of Assistant. They come from Valley’s shared subscription service, which works independently of Assistant and keeps its export and lifecycle integration.

## One-time ownership transfer

Keep Valley closed. Complete the core realm-layout transfer first. `tooling/transfer-assistant.mjs` prepares a separate recovery backup containing every changed source and staged destination; it verifies encrypted values without printing them. Run preparation through the same Electron/Valley identity that can decrypt existing credentials:

```sh
/path/to/Electron tooling/transfer-assistant.mjs --realm=/explicit/realm --user-data=/explicit/device/profile --backup=/external/recovery/assistant-transfer
node tooling/transfer-assistant.mjs --apply --backup=/external/recovery/assistant-transfer
```

The first command stages only. The second verifies source baselines, writes and verifies destinations, removes transferred sources, and records completion last. Rerun the apply command to resume an interrupted transfer. Unchanged shipped provider packages are verified against their original hashes and retired into the recovery backup because core now supplies them. Changed sources, conflicting policies or credentials, and enabled custom provider packages require resolution before ownership switches; no legacy reader remains in the runtime. The recovery plan records original paths and hashes.

Existing IDs, model selections, explicit attachment destinations, and resolvable file links are retained. Attachment references with uncertain ownership are imported without deletion rights. Missing associations are listed in `transfer-report.json`. Startup imports the verified transfer records through Assistant's dataset service before admitting conversations.

## Package

- `manifest.json`: readable English identity, version, and paired `author` / `authorUrl` arrays.
- `config.json`: runtime entry points, permissions, contributions, and storage declarations.
- `src/`: plugin interface and background engine.
- `locales/`: English, German, Spanish, French, and Simplified Chinese catalogs.
- `tests/`: package-owned checks using the portable SDK testkit.
- `runtime/`: compiled installation artifact, including the package’s locale catalogs.
- `vendor/`: pinned SDK/testkit/build tools and bundled native runtimes, licenses, source patches, and build inputs.

The package’s `manifest.name` and `manifest.description` catalog entries translate its identity, including while disabled. Missing translations fall back to this package’s English catalog. A plugin never falls back to Valley’s catalog or another plugin’s catalog.

## Chat appearance

The right sidebar has Chat, Telegram and WhatsApp icons beside Voice in its persistent top header; Voice is parked and its button stays disabled until it is available. Its chat list, search, projects, conversation, voice and conversation settings work without opening the main workspace. Back returns to the list; drafts stay with their conversation.

The composer and messages use Valley’s shared light/dark theme directly. The background uses `--surface-color-alt`; messages use `--content-text`, `--content-muted`, and `--surface-raised`. Elevated inputs use `--input-elevated-{bg,border,placeholder,shadow}`, menus use `--menu-glass-{bg,border,shadow}`, and actions use `--hover-bg-strong`, `--button-contrast-{bg,text}`, and `--warning-strong-color`. These semantic tokens cross the sandbox style contract and remain theme-overridable. There is no separate plugin palette or duplicated color fallback. Message prose (prompts and replies, in the main page and the right sidebar) renders as Markdown in the host's embedded reading view with the note reading view's typography: font, size, line height, paragraph and heading spacing, heading sizes, inline code and tables follow the theme's Markdown settings, and a streaming reply uses the same font, size and line height. Work details (tool rows, commentary, command output), fenced code and the composer keep their compact sizes; bubble padding and composer geometry are unchanged.

## Development and releases

Use Node 24.19.0 and npm 11.17.0. From this repository, run:

```sh
npm ci
npm run check
```

The check validates types and package boundaries, runs the package tests, and rebuilds `runtime/`. It requires no Valley source checkout. Keep the rebuilt runtime, locale files, dependency lock, and vendored tools with each release. Increment the package and manifest versions together.

Valley release maintainers explicitly import the compiled artifact into the application’s `plugins.lock.json`; building Valley does not build or read this repository. All privileged work uses declared SDK capabilities, authenticated IPC, and explicit grants. Disabling or unloading the plugin releases its subscriptions and resources.

The model label's menu has a Reasoning effort submenu with Default plus only the levels the selected model supports; the choice is saved per conversation. Default uses the provider default. Changing models clears an incompatible effort. DeepSeek thinking continuation is retained privately with the conversation and returned to the same provider/model for tool calls. Model pickers include usable API-key connections and discovered local models; unavailable saved selections never silently switch providers.

Chat, Telegram, and WhatsApp have separate sidebar views. Connection status appears per conversation; remote chats are read-only mirrors with a compact connection strip. A green indicator requires a successful Telegram poll or authenticated WhatsApp webhook. Failed reply delivery appears in the mirrored conversation. Channel rows use equal 5px list insets, a renameable chat title and full last-chat date/time above the original channel identity. Time mode preserves date grouping. Projects and the ordinary New Chat button remain in Chat.

The Conversation sidebar and composer offer Realm only and Full access. Realm only confines file and terminal work to the realm. Full access enables external files, folders, and terminal commands directly in any conversation, including Desktop coding, without requiring a Project or folder picker. Explicit Guards and unsaved-editor protections still apply. Turning Full access off invalidates external access and stops affected processes. Projects continue to provide shared instructions and a preferred working directory; deleting one never deletes its files.

## Content Search

Global Content Search includes saved conversation titles and user/assistant messages. Select a result to reopen that conversation and continue chatting; searching does not start a model request. Settings → Search → Content Search controls inclusion. Tool output and system instructions are excluded. The plugin maintains a rebuildable `chat_search` dataset in its cache; JSONL chat histories remain the source of truth.

Chat Settings shows the active DeepSeek harness, current new-chat defaults, composer preferences, and a file-manager shortcut to stored chats. Evaluation packages remain separate. Projects are simple sidebar folders; their gear opens the exact project under Settings → Assistant → Projects for shared instructions, working folders, and deletion.

## Workflow integration

The backend explicitly registers its supported blocks through `registerWorkflowContribution`. Workflow calls the owning operations with their original authentication, cancellation, grants, revisions, and receipts. The catalogue publishes Draft-07 parameter and port contracts; credential administration and approval bypasses are excluded. Workflow availability is configured separately in Workflow → Plugins. Existing account, connection, and profile settings remain owned by this plugin.

Workflow output collections are explicit: `listChats` → `$.chats`, `readChat` → `$.thread.messages`, `readMemory` → `$.memory`. Selectors are relative to each execution item’s `json`. Session state contains queues, thread messages and attachments, so those snapshots have no collection selector. Telegram delivery IDs remain receipt metadata.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
