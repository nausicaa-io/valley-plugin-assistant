---
name: realm-notes
description: Find, create and link notes in this realm the way its notes already are, without renaming or moving anything silently.
when: The user asks to find a note, file something away, create a note, add links between notes or tidy a note's properties.
arguments: "[what to find or create]"
---
# Notes in the realm

Work with the realm's own conventions. Look before you write: the realm already shows how its notes are named, where they live and which properties they carry.

## Find
1. Search with the realm's file and search commands (discover them with `command_list`, read each one with `command_describe` before using it). Search titles first, then content, then properties and tags.
2. When several notes match, compare their paths, titles and first lines and name the candidates with their realm-relative paths; do not pick one silently when the choice matters.
3. Quote what you found with its path, so the user can open it.

## Create
1. Read two or three notes in the target folder first. Follow their file naming (spaces or hyphens, capitalisation, date prefixes), heading style and frontmatter keys and their order.
2. Put the note in the folder where notes like it already live. Create a folder only when nothing fits and say that you did.
3. Frontmatter: use only keys the neighbouring notes use, with values taken from the user's words or from sources you read. Never invent dates, statuses, authors or tags.
4. Check that the file name is free. Never overwrite an existing note; pick another name and say so.

## Link
- Write a wikilink with the file name alone when that name is unique in the realm: `[[Note name]]`.
- When two or more files share that name, write the full realm-relative path without the extension: `[[folder/sub/Note name]]`. Check uniqueness with a search; do not guess.
- Keep the target's exact spelling. Use an alias for display text: `[[Note name|shown text]]`. Link to a heading with `#Heading` and to a block with `#^block-id`, only when that heading or block exists.
- Embed with `![[…]]` only when the content should appear inside the note; otherwise link.
- Add links where they help the reader, not to every repeated word.

## Never silently
- Never rename, move or delete a note, folder or attachment unless the user asked for exactly that. If a rename would help, propose it and wait.
- Never rewrite text the user did not ask you to change. Preserve existing frontmatter, aliases, tags, block IDs, embeds and media.
- After editing, read the note back and check that every link you added resolves.

Finish with what changed and where, one line per note, with realm-relative paths.
