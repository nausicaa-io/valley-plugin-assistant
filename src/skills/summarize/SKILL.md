---
name: summarize
description: Summarise a note, PDF or attachment faithfully, with page or section references for every point.
when: The user asks for a summary, the key points, a short version or an overview of a document, note or attachment.
arguments: "[note, file or attachment, and the length you want]"
---
# Summarise with references

## Read all of it first
1. Identify the source: a note (read it with the realm's file commands), an attachment of this conversation (`attachment_list`, then `attachment_read`), or a file the user named. If it is unclear which document is meant, ask once.
2. Read the whole source before writing. A PDF is read ten pages at a time: continue with `attachment_read` from the next page it reports until the end. Long text continues from the offset it reports. Note the page numbers (PDF) or the headings (notes, Office documents) as you go.
3. If a part cannot be read (a scanned page without text, a damaged file), say which part and summarise only what was read.

## Write the summary
- Start with two or three sentences that say what the document is and what it concludes.
- Then the key points as a short list, in the document's own order. Every point ends with its reference: `(p. 4)`, `(pp. 12–14)` for a PDF; `(§ Methods)` or the heading text for a note or an Office document; a wikilink with an anchor, `[[Note name#Heading]]`, when the source is a note in the realm.
- Keep the source's numbers, names, units and dates exactly. Mark anything uncertain in the source as uncertain; never fill a gap with general knowledge.
- Separate what the document says from your own reading of it. If you add an assessment, put it last under its own heading.
- Match the length the user asked for. Without one: at most about 200 words for a note, about 400 for a long document.
- Write in the language of the user's message, quoting the source in its own language where the wording matters.

## Saving it
Only when the user asks to save the summary: create it as a note next to the source (or where the user says), link it to the source, and follow the realm's naming and frontmatter (see the realm-notes skill).
