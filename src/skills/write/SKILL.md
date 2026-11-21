---
name: write
description: Draft or rewrite text in the realm's own style and conventions, ready to paste or to save as a note.
when: The user asks to write, draft, rewrite, shorten, expand or polish a text, an email, a note or a section.
arguments: "[what to write and for whom]"
---
# Write in the realm's style

## Before drafting
1. Make sure you know the purpose, the reader and the length. Infer them from the request and the conversation; ask one short question only if a wrong guess would make the draft useless.
2. Follow the realm's conventions from its instructions (the "Work inside the realm" instructions you were given, kept in `instructions/realm.md`): links, properties, formatting.
3. Learn the style from the realm itself: read two or three notes of the same kind (the same folder, the same type in their frontmatter, or notes the user named). Take from them the tone, the person (I, we, impersonal), sentence length, heading levels, list style, and how dates, numbers and units are written.
4. Collect the facts from the user's message and the sources they pointed to. Do not invent facts, quotes, figures or references; leave a clearly marked gap such as `[date?]` instead.

## Drafting
- Lead with the point. One idea per paragraph. Prefer concrete words to general ones.
- Use Markdown as the realm's notes do: headings only for longer texts, lists for real enumerations, tables when a comparison reads better as one, wikilinks to notes that exist (unique file name, or the full realm-relative path when names collide).
- Keep the user's own wording where they gave it, and their language. Keep names, terms and spelling consistent with the realm.
- When rewriting, keep the meaning and every fact; change only what the user asked for (tone, length, structure). Say briefly what you changed if it is not obvious.

## Delivering
- Give the draft first, then at most two lines on open points or choices you made.
- Save it as a note only when asked; then follow the realm-notes skill for location, naming and frontmatter, and never overwrite an existing note.
