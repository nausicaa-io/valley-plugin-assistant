# Assistant

## An AI that works inside your realm

Chat with an AI that reads and edits your realm: it works from your notes, shows every step it takes, and stays in reach in the sidebar, in projects, and on Telegram and WhatsApp.

![A chat in the Harbor booking app project: Assistant read three research notes, wrote a meeting note and lists the fixes in a table, with the steps folded under Worked for 28s](gallery/dark/chat.png)

## Work from your notes

Ask in plain words and Assistant searches the realm, reads notes, runs commands of your plugins and writes the result back as a note. Its steps fold under **Worked for** so the reply stays short; open them to see each file it read and each command it ran.

![The work of a turn unfolded: Assistant read the release plan, ran the To-Do list command and searched the realm before naming the two tasks that block Release 2.0](gallery/dark/work.png)

Type `/plan` to get a plan first: Assistant answers with the steps it would take, and nothing changes until you choose **Yes, implement it** (or **Refine plan**).

## See every step

The **Trajectory** view lays out a turn as a timeline of input, model and tool steps, with one row per step. Select a row and the step inspector in Properties shows its timing, which call asked for it, its payload and result, and its share of the turn.

![The Trajectory view of a turn: a timeline of input, model and tool steps, every step as a row, and the step inspector with timing, calls and token share](gallery/dark/trajectory.png)

## Beside the note you are writing

Assistant also lives in the right sidebar, with its chat list, search, projects and the open conversation, so it stays next to the note it is working on. The left sidebar groups chats under **Pinned**, **Projects** and **Recents**, and **Search chats** finds any of them.

![Assistant in the right sidebar next to the meeting note it wrote, drafting a short message for the Harbor team](gallery/dark/sidebar.png)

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

![Assistant settings: chat defaults, personalities, instructions, projects, and the Telegram and WhatsApp channels](gallery/dark/settings.png)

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

[repository]: https://github.com/nausicaa-io/valley-plugin-assistant
