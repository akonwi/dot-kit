---
name: knowledge-base
description: Search, retrieve, write, and update Markdown documents in the `memory` MCP knowledge base. Use whenever the user asks to look up prior notes or decisions, search the knowledge base or memory, read or edit stored documents, or save knowledge for later retrieval, even if they say "kb", "memory", or "notes".
---

# Knowledge Base (`memory` MCP)

Use the `memory` MCP tool namespace to search, read, and write Markdown documents organized into named collections. Inspect the `memory` namespace (`list` / `describe`) when you need exact tool signatures.

If the `memory` MCP server is not configured in the current session, inform the user and offer to add it to `~/.kit/mcp.json` (or `.mcp.json` in the project):

```json
{
  "mcpServers": {
    "memory": {
      "description": "Knowledge base and memory store",
      "url": "https://kb.ranger.house/mcp",
      "auth": "oauth"
    }
  }
}
```

## Search and retrieval

1. **Discover collections and folder trees first:**
   List the available collections to see their descriptions, nested `folders` tree (`pathPrefix`, `description`, `documentCount`), and path-prefix contexts before assuming collection or folder names.

2. **Search with lexical queries:**
   - Queries run against SQLite FTS5 (`porter unicode61`) with weighted BM25 ranking across path, title, and body.
   - Multiple words are implicit `AND`: `sqlite migrations`
   - Exact phrases use double quotes: `"schema migration"`
   - Prefix matches use a trailing asterisk on unquoted terms: `migrat*`
   - Filter by `collections` and/or nested `pathPrefix` when the target collection or subfolder is known.
   - If a query returns too few matches, retry with synonyms or prefix terms.

3. **Retrieve full context:**
   - Search results return short snippets around matched terms.
   - Retrieve the full document (or a 1-based line range for long documents) by virtual path (`collection/relative-path.md`) or content ID before making claims that depend on context outside a snippet.
   - Cite documents by virtual path and include the short content ID when helpful.

## Writing and updating documents

1. **Check before writing:**
   Search or list the target collection first so continuations update an existing document rather than creating a duplicate.
2. **Prefer surgical updates on existing documents:**
   - Create new documents or full replacements at `collection/path.md`.
   - Patch existing documents (append, prepend, exact text replacement, or line-range replacement) instead of re-sending large unchanged bodies.
   - Include a concise revision summary describing the change.
3. **Verify:**
   Writes and patches update the full-text index synchronously in the same transaction. Confirm the returned virtual path, content ID, and revision number.

## Gotchas

- **Collection names vs. paths:** Collection names are matched case-insensitively, while relative document paths inside a collection are case-sensitive.
- **Optimistic concurrency:** When updating or patching an existing document, pass its current content hash / short ID (`expectedHash`) from your last read so concurrent edits are not overwritten.
- **Quotes and wildcards in search:** Unmatched quotes (`"foo`) or wildcards inside or attached to quoted phrases (`"foo"*`, `fo*o`) fail query validation. Place `*` only at the end of a single unquoted word (`foo*`).
