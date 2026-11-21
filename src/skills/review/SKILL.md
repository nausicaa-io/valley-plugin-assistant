---
name: review
description: Review the uncommitted changes in a project's working tree and report findings with file and line references.
when: In a project chat, the user asks to review changes, check a diff, look over work before a commit, or find bugs in recent edits.
arguments: "[what to focus on]"
requires: [project]
---
# Review the working tree

This skill needs a project chat with its working folder (a Git repository). If the conversation has no project folder, say so and stop.

## Collect the changes
1. With `project_command` in the project's working directory, run `git status --short` and `git diff --stat`, then `git diff` (unstaged) and `git diff --cached` (staged). Include untracked files from the status by reading them.
2. If the diff is large, review file by file; read the full current file around each change when the diff alone does not show enough context.
3. Read the project's own instructions (AGENTS.md, CONTRIBUTING, README) and the relevant configuration to know its conventions and how it tests.

## Review
Look for, in this order:
1. **Bugs**: wrong logic, unhandled cases, off-by-one errors, broken error handling, race conditions, resource leaks, data loss.
2. **Security**: injection, secrets in code, unsafe paths, missing validation of input that crosses a trust boundary.
3. **Behaviour changes** the author may not intend: changed defaults, removed checks, API or file-format changes without migration.
4. **Tests**: changed behaviour without a test, tests that cannot fail, removed assertions.
5. **Conventions** of this project and clarity, only where it matters.

Do not edit any file during a review unless the user asks you to fix something.

## Report
- Start with one line: the overall verdict and the number of findings by severity.
- Then each finding as: **severity** (blocker, major, minor, nit) · `path/to/file.ext:line` · what is wrong · why it matters · a concrete fix. Use the line numbers of the current file.
- Order by severity. Group repeated issues into one finding with all locations.
- Say what you checked and could not check (for example tests you did not run). If you ran tests or a type check, report the command and its result.
- If there are no real findings, say so plainly; do not invent minor ones.
