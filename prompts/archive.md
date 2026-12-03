---
description: Archive the current Kit session into the knowledge base
---
Activate the `knowledge-base` skill for `memory` MCP guidance, then execute the archival workflow below. Do not merely draft or describe the archive: write or update the Markdown entry in `memory`, verify that it is searchable, and report the virtual path written.

Optional focus supplied by the user: $@

If no focus was supplied, infer the project and topic from the session.

## 1. Resolve the project collection and path structure

Knowledge in `memory` is organized around **project-level collections** (named after the project or repository slug, such as `kit`, `ranger`, `cubby`, `ard`, `ram`), with a consistent folder hierarchy inside each collection:

- `<project>/threads/YYYY-MM-DD-<topic>.md` — archived Kit sessions and work journals
- `<project>/notes/<topic>.md` — technical explorations, reference notes, and research
- `<project>/decisions/<topic>.md` — architecture and design decisions (when stored outside the repo)

When resolving where to write:

1. Infer the project name from the session's repository or working directory (or user-supplied focus).
2. Call `collections` in the `memory` MCP namespace to inspect existing collections and their folder trees.
3. If a collection for the project already exists, archive this session under `<project>/threads/YYYY-MM-DD-<topic>.md` (or follow the collection's established thread folder if it uses one).
4. If the project does not have its own collection yet, create the `<project>` collection with a concise description via `collection_save` (and set a context description for `threads`) before writing `<project>/threads/YYYY-MM-DD-<topic>.md`.
5. Only fall back to a general collection (such as `notes` or `kit threads`) when the session is not tied to any specific project.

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

Before writing, search the target project collection via `memory` (`search` / `list` with `pathPrefix: "threads"`) for the topic, date, and distinctive decisions.

- Update an existing entry (via `patch` or `write` with `expectedHash`) when it clearly represents the same work thread/session.
- Otherwise create `<project>/threads/YYYY-MM-DD-<topic>.md`.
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

Writes and patches in `memory` are indexed synchronously. After writing or updating the entry, run a focused `search` in the target collection (with `pathPrefix: "threads"`) for distinctive verification terms and confirm that the intended virtual path and revision are returned.

## 6. Report

Report:

- whether an entry was created or updated (and whether a new project collection was initialized);
- the knowledge-base virtual path, short content ID, and revision number;
- the main topics preserved;
- search verification results;
- any omissions or unresolved errors.

## Raw Kit session history

`~/.kit/sessions/*.jsonl` is a fallback source, not the durable knowledge base. Session compaction can remove earlier turns, and raw logs contain noisy operational detail. Use raw session history only when archived Markdown and current evidence are insufficient; synthesize useful outcomes rather than copying JSONL or a complete transcript.
