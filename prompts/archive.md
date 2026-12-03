---
description: Archive the current Kit session into the knowledge base
---
Activate the `knowledge-base` skill for `memory` MCP guidance, then execute the archival workflow below. Do not merely draft or describe the archive: write or update the Markdown entry in `memory`, verify that it is searchable, and report the virtual path written.

Optional focus supplied by the user: $@

If no focus was supplied, infer the project and topic from the session.

## 1. Resolve the archive collection

List collections via the `memory` MCP server (`collections` tool) and check for `journal` or `Coding sessions` (or a collection explicitly requested by the user). If no suitable work-journal collection exists, stop and ask which collection the archive should live in.

## 2. Gather evidence

Summarize durable outcomes from available evidence:

- the current conversation and active scratchpad;
- current working directory and project documentation;
- `git status --short --branch`;
- relevant `git log --oneline` entries;
- changed files or diff summaries;
- tests, builds, benchmarks, and validation actually run;
- decisions, constraints, unresolved issues, and next steps stated in the session.

Do not claim work that was merely proposed. Distinguish committed work from uncommitted changes.

## 3. Find an existing entry

Before writing, search the target collection via `memory` (`search` / `list`) for the project, topic, date, and distinctive decisions.

- Update an existing entry (via `patch` or `write` with `expectedHash`) when it clearly represents the same work thread/session.
- Otherwise create `YYYY-MM-DD-<project-or-topic>.md` in the target collection.
- If that filename belongs to different work, add a concise distinguishing suffix instead of overwriting it.

## 4. Write durable Markdown

Use concise frontmatter when appropriate:

```yaml
---
date: YYYY-MM-DD
project: project-name
repository: /absolute/path
status: active
tags:
  - kit-session
---
```

A useful entry normally contains:

- `#` descriptive title;
- `## Summary`;
- `## Completed` or `## Outcomes`;
- `## Decisions`;
- `## Validation`;
- `## Open issues` when applicable;
- `## Next steps`.

Include important commit hashes, file paths, commands, measurements, and error resolutions when they improve future retrieval. Prefer a synthesized journal over a turn-by-turn transcript.

Never archive:

- API keys, tokens, credentials, cookies, or private keys;
- raw authentication/configuration secrets;
- hidden chain-of-thought or private reasoning;
- irrelevant command output or the complete conversation transcript;
- sensitive personal/customer data unless the user explicitly requests it and the destination is appropriate.

## 5. Verify

Writes and patches in `memory` are indexed synchronously. After writing or updating the entry, run a focused `search` in the target collection for distinctive verification terms and confirm that the intended virtual path and revision are returned.

## 6. Report

Report:

- whether an entry was created or updated;
- the knowledge-base virtual path, short content ID, and revision number;
- the main topics preserved;
- search verification results;
- any omissions or unresolved errors.

## Raw Kit session history

`~/.kit/sessions/*.jsonl` is a fallback source, not the durable knowledge base. Session compaction can remove earlier turns, and raw logs contain noisy operational detail. Use raw session history only when archived Markdown and current evidence are insufficient; synthesize useful outcomes rather than copying JSONL or a complete transcript.
