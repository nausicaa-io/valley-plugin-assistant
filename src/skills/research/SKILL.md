---
name: research
description: Research a question on the web and answer with cited sources, separating what the sources say from what is uncertain.
when: The user asks to look something up, find current information, compare sources or check a claim.
arguments: "[question]"
requires: [web]
---
# Research with sources

## Plan the search
1. Restate the question in one line for yourself. If it is ambiguous in a way that changes the answer, ask once; otherwise choose the most likely reading and say which one you chose.
2. Check the realm first when the question is about the user's own material: search the notes before going to the web.
3. Search the web for primary sources first (official documentation, standards, papers, the organisation that publishes the data), then reputable secondary ones. Prefer recent sources for anything that changes over time and note their dates.

## Read and compare
- Open and read the sources; do not rely on search snippets.
- Look for at least two independent sources for every claim that matters. When sources disagree, report the disagreement and which source is more authoritative or more recent.
- Keep exact figures, units, dates and names from the source. Never invent a source, a quotation, a URL or a number.

## Answer
- Lead with the direct answer in one to three sentences.
- Then the supporting points. Every claim ends with its citation as a Markdown link: `[Publisher or title, year](https://…)`. Put a short **Sources** list at the end with each link once.
- Mark what is uncertain, disputed or out of date, and what you could not verify.
- Quote sparingly and briefly; summarise in your own words.
- Answer in the language of the user's question.

When the user asks to keep the result, save it as a note following the realm-notes skill, with the sources list included.
