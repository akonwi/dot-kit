// Reads the unread count of the user's Linear inbox. Read-only: one GraphQL
// query that asks for notification IDs and the workspace's URL key, never
// titles or bodies, and no mutations.

export const LINEAR_API = "https://api.linear.app/graphql";
/** Unread notifications counted per request; more shows as `50+`. */
export const PAGE = 50;
const TIMEOUT_MS = 15_000;

const QUERY = `query LinearNotificationsUnread {
  inboxNotifications(first: ${PAGE}, unreadOnly: true) { nodes { id } pageInfo { hasNextPage } }
  organization { urlKey }
}`;

export type FetchResult =
  | { kind: "ok"; unread: number; hasMore: boolean; urlKey: string | null }
  | { kind: "auth" }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "error"; message: string };

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

type GraphQLResult =
  | { kind: "ok"; data: any }
  | { kind: "auth" }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "error"; message: string; paths?: string[] };

/** Sends one GraphQL request, never throwing for API or network failures. */
async function graphql(apiKey: string, fetcher: Fetcher, query: string, variables: object, signal?: AbortSignal): Promise<GraphQLResult> {
  const signals = [AbortSignal.timeout(TIMEOUT_MS)];
  if (signal) signals.push(signal);
  let response: Response;
  try {
    response = await fetcher(LINEAR_API, {
      method: "POST",
      // Personal API keys go in Authorization without a Bearer prefix.
      headers: { "Content-Type": "application/json", Authorization: apiKey },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return { kind: "error", message: `network: ${describe(error)}` };
  }
  const retryAfter = retryAfterMs(response.headers.get("retry-after"));
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    // Classified by status below.
  }
  const code: unknown = body?.errors?.[0]?.extensions?.code;
  if (response.status === 401 || response.status === 403 || code === "AUTHENTICATION_ERROR" || code === "FORBIDDEN") {
    return { kind: "auth" };
  }
  if (response.status === 429 || code === "RATELIMITED") return { kind: "rate_limited", retryAfterMs: retryAfter };
  if (!response.ok) return { kind: "error", message: `HTTP ${response.status}` };
  if (body?.data == null) {
    const paths = (body?.errors ?? []).map((error: any) => error?.path?.[0]).filter((path: unknown) => typeof path === "string");
    return { kind: "error", message: typeof code === "string" ? `GraphQL ${code}` : "unexpected response", paths };
  }
  return { kind: "ok", data: body.data };
}

/** Fetches the unread count with apiKey, never throwing for API or network failures. */
export async function fetchUnread(apiKey: string, fetcher: Fetcher, signal?: AbortSignal): Promise<FetchResult> {
  const result = await graphql(apiKey, fetcher, QUERY, {}, signal);
  if (result.kind !== "ok") return result;
  const inbox = result.data.inboxNotifications;
  if (!Array.isArray(inbox?.nodes)) return { kind: "error", message: "unexpected response" };
  const urlKey: unknown = result.data.organization?.urlKey;
  return {
    kind: "ok",
    unread: inbox.nodes.length,
    hasMore: inbox.pageInfo?.hasNextPage === true,
    urlKey: typeof urlKey === "string" && /^[A-Za-z0-9-]{1,64}$/.test(urlKey) ? urlKey : null,
  };
}

/** A Linear issue a session is working on. */
export interface Ticket {
  id: string;
  identifier: string;
  url: string;
}

function ticket(value: any): Ticket | null {
  return typeof value?.id === "string" && typeof value?.identifier === "string" && isLinearURL(value?.url)
    ? { id: value.id, identifier: value.identifier, url: value.url }
    : null;
}

function isLinearURL(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("https://linear.app/") && value.length <= 2048;
}

/** The shape of a ticket identifier, such as CCA-2527. */
export const IDENTIFIER = "^[A-Za-z][A-Za-z0-9]{0,9}-[0-9]{1,9}$";

/** Finds a ticket by identifier, or null when it doesn't exist or the key can't see it. */
export async function findTicket(
  apiKey: string,
  fetcher: Fetcher,
  identifier: string,
  signal?: AbortSignal,
): Promise<{ kind: "ok"; ticket: Ticket | null } | Exclude<GraphQLResult, { kind: "ok" }>> {
  const result = await graphql(apiKey, fetcher, "query LinearFindTicket($id: String!) { issue(id: $id) { id identifier url } }", { id: identifier }, signal);
  if (result.kind === "error" && result.paths?.includes("issue")) return { kind: "ok", ticket: null };
  if (result.kind !== "ok") return result;
  return { kind: "ok", ticket: ticket(result.data.issue) };
}

/** A Linear document a session watches. */
export interface LinearDocument {
  id: string;
  slugId: string;
  /** The document's content ID, which its edit history is kept under. */
  contentId: string;
  title: string;
  url: string;
}

/** The shape of a document reference: its URL, or the ID at the end of it. */
export const DOCUMENT_REFERENCE = "^(https://linear\\.app/\\S+|[A-Za-z0-9-]{6,64})$";

/** The ID Linear looks a document up by, from its URL or its ID, or null. */
export function documentKey(reference: string): string | null {
  const value = reference.trim();
  const url = value.match(/^https:\/\/linear\.app\/[^/\s]+\/document\/([^/?#\s]+)/);
  if (url) {
    const slug = url[1].split("-").pop() ?? "";
    return /^[A-Za-z0-9]{6,64}$/.test(slug) ? slug.toLowerCase() : null;
  }
  return /^[A-Za-z0-9-]{6,64}$/.test(value) ? value.toLowerCase() : null;
}

function cleanTitle(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim() : "";
  return text.length > 120 ? text.slice(0, 119) + "…" : text || "Untitled";
}

/** Finds a document by its URL key or ID, or null when it doesn't exist or the key can't see it. */
export async function findDocument(
  apiKey: string,
  fetcher: Fetcher,
  key: string,
  signal?: AbortSignal,
): Promise<{ kind: "ok"; document: LinearDocument | null } | Exclude<GraphQLResult, { kind: "ok" }>> {
  const result = await graphql(
    apiKey,
    fetcher,
    "query LinearFindDocument($id: String!) { document(id: $id) { id slugId documentContentId title url } }",
    { id: key },
    signal,
  );
  if (result.kind === "error" && result.paths?.includes("document")) return { kind: "ok", document: null };
  if (result.kind !== "ok") return result;
  const value = result.data.document;
  if (typeof value?.id !== "string" || typeof value?.slugId !== "string" || typeof value?.documentContentId !== "string" || !isLinearURL(value?.url)) {
    return { kind: "ok", document: null };
  }
  return { kind: "ok", document: { id: value.id, slugId: value.slugId, contentId: value.documentContentId, title: cleanTitle(value.title), url: value.url } };
}

/** Something another actor did on a ticket or document. */
export interface Activity {
  id: string;
  kind: "comment" | "status" | "assignee" | "edit" | "resolved";
  createdAt: string;
  actor: string;
  url: string;
  from?: string | null;
  to?: string | null;
  toMe?: boolean;
  /** A comment that replies to another. */
  reply?: boolean;
}

/** Recent activity per issue or document ID, newest first. */
export type ActivityByIssue = Record<string, Activity[]>;

/** What to fetch activity for. */
export interface Targets {
  issues: string[];
  documents: { id: string; contentId: string }[];
}

const COMMENTS = 20;
const HISTORY = 30;
const DOCUMENT_COMMENTS = 50;
/** Document comments and edits this recent are fetched. */
const DOCUMENT_WINDOW_MS = 3 * 24 * 60 * 60_000;

/**
 * Fetches recent activity on targets in one request, leaving out what the API
 * key's own user did: comments and status and assignee changes on issues, and
 * comments, resolved threads, and edits on documents. Asks for who did what
 * and links, never comment bodies or document content.
 */
export async function fetchActivity(
  apiKey: string,
  fetcher: Fetcher,
  targets: Targets,
  signal?: AbortSignal,
  now: number = Date.now(),
): Promise<{ kind: "ok"; activity: ActivityByIssue; missing: string[] } | Exclude<GraphQLResult, { kind: "ok" }>> {
  const first = await fetchActivityOnce(apiKey, fetcher, targets, signal, now);
  if (first.kind !== "error" || !first.paths?.length) return first.kind === "ok" ? { ...first, missing: [] } : first;
  // A deleted or inaccessible issue or document fails the whole request; leave it out.
  const missing = [
    ...targets.issues.filter((_, index) => first.paths!.includes(`i${index}`)),
    ...targets.documents.filter((_, index) => first.paths!.includes(`d${index}`) || first.paths!.includes(`h${index}`)).map((doc) => doc.id),
  ];
  if (missing.length === 0) return first;
  const rest = { issues: targets.issues.filter((id) => !missing.includes(id)), documents: targets.documents.filter((doc) => !missing.includes(doc.id)) };
  const second = await fetchActivityOnce(apiKey, fetcher, rest, signal, now);
  return second.kind === "ok" ? { ...second, missing } : second;
}

async function fetchActivityOnce(
  apiKey: string,
  fetcher: Fetcher,
  targets: Targets,
  signal: AbortSignal | undefined,
  now: number,
): Promise<{ kind: "ok"; activity: ActivityByIssue } | Exclude<GraphQLResult, { kind: "ok" }>> {
  const { issues, documents } = targets;
  if (issues.length === 0 && documents.length === 0) return { kind: "ok", activity: {} };
  const actor = "actor { displayName isMe } botActor { name userDisplayName }";
  const author = "user { displayName isMe } botActor { name userDisplayName } externalUser { name }";
  const parts = issues.map(
    (_, index) => `i${index}: issue(id: $i${index}) {
    id url
    comments(first: ${COMMENTS}) { nodes { id createdAt url ${author} } }
    history(first: ${HISTORY}) { nodes { id createdAt ${actor} fromStateId toStateId fromState { name } toState { name }
      fromAssigneeId toAssigneeId fromAssignee { displayName } toAssignee { displayName isMe } } }
  }`,
  );
  documents.forEach((_, index) => {
    parts.push(`d${index}: document(id: $d${index}) {
    id url
    comments(first: ${DOCUMENT_COMMENTS}, filter: { updatedAt: { gt: $since } }) { nodes { id createdAt url parent { id } ${author}
      resolvedAt resolvingUser { displayName isMe } } }
  }`);
    parts.push(`h${index}: documentContentHistory(id: $h${index}) { history { id createdAt actorIds } }`);
  });
  const declarations = [
    ...issues.map((_, index) => `$i${index}: String!`),
    ...documents.flatMap((_, index) => [`$d${index}: String!`, `$h${index}: String!`]),
    ...(documents.length > 0 ? ["$since: DateTimeOrDuration!"] : []),
  ];
  const query = `query LinearTicketActivity(${declarations.join(", ")}) {
  ${documents.length > 0 ? "viewer { id }\n  " : ""}${parts.join("\n  ")}
}`;
  const since = new Date(now - DOCUMENT_WINDOW_MS).toISOString();
  const variables: Record<string, string> = Object.fromEntries(issues.map((id, index) => [`i${index}`, id]));
  documents.forEach((doc, index) => {
    variables[`d${index}`] = doc.id;
    variables[`h${index}`] = doc.contentId;
  });
  if (documents.length > 0) variables.since = since;
  const result = await graphql(apiKey, fetcher, query, variables, signal);
  if (result.kind !== "ok") return result;
  const activity: ActivityByIssue = {};
  issues.forEach((id, index) => {
    const issue = result.data[`i${index}`];
    if (issue && isLinearURL(issue.url)) activity[id] = parseActivity(issue);
  });
  if (documents.length > 0) {
    const me: unknown = result.data.viewer?.id;
    const edits = documents.map((_, index) =>
      ((result.data[`h${index}`]?.history ?? []) as any[]).filter(
        (entry) => typeof entry?.createdAt === "string" && entry.createdAt > since && Array.isArray(entry.actorIds) && entry.actorIds.some((id: unknown) => id !== me),
      ),
    );
    const others = [...new Set(edits.flat().flatMap((entry) => entry.actorIds.filter((id: unknown) => typeof id === "string" && id !== me)))];
    const names = await userNames(apiKey, fetcher, others as string[], signal);
    documents.forEach((doc, index) => {
      const value = result.data[`d${index}`];
      if (value && isLinearURL(value.url)) activity[doc.id] = parseDocumentActivity(value, edits[index], me, names);
    });
  }
  return { kind: "ok", activity };
}

/** Display names of users, or an empty map when they can't be fetched. */
async function userNames(apiKey: string, fetcher: Fetcher, ids: string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const result = await graphql(apiKey, fetcher, "query LinearUserNames($ids: [ID!]) { users(filter: { id: { in: $ids } }) { nodes { id displayName } } }", { ids: ids.slice(0, 50) }, signal);
  if (result.kind === "ok") {
    for (const user of result.data.users?.nodes ?? []) if (typeof user?.id === "string" && typeof user?.displayName === "string") names.set(user.id, user.displayName);
  }
  return names;
}

/** Activity on a document by anyone but the key's user (me), newest first. */
export function parseDocumentActivity(document: any, edits: any[], me: unknown, names: Map<string, string>): Activity[] {
  const result: Activity[] = [];
  for (const comment of document.comments?.nodes ?? []) {
    if (typeof comment?.id !== "string") continue;
    const url = isLinearURL(comment.url) ? comment.url : document.url;
    if (!comment.user?.isMe && typeof comment.createdAt === "string") {
      result.push({
        id: `comment:${comment.id}`,
        kind: "comment",
        createdAt: comment.createdAt,
        actor: comment.user?.displayName ?? botName(comment.botActor) ?? comment.externalUser?.name ?? "Someone",
        url,
        reply: comment.parent != null,
      });
    }
    if (typeof comment.resolvedAt === "string" && !comment.resolvingUser?.isMe) {
      result.push({ id: `resolved:${comment.id}`, kind: "resolved", createdAt: comment.resolvedAt, actor: comment.resolvingUser?.displayName ?? "Someone", url });
    }
  }
  for (const entry of edits) {
    if (typeof entry?.id !== "string") continue;
    const actors = [...new Set((entry.actorIds as unknown[]).filter((id): id is string => typeof id === "string" && id !== me).map((id) => names.get(id) ?? "Someone"))];
    result.push({ id: `edit:${entry.id}`, kind: "edit", createdAt: entry.createdAt, actor: actors.join(", "), url: document.url });
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function botName(bot: any): string | null {
  return bot?.userDisplayName ?? bot?.name ?? null;
}

/** Activity on issue by anyone but the key's user, newest first. */
export function parseActivity(issue: any): Activity[] {
  const result: Activity[] = [];
  for (const comment of issue.comments?.nodes ?? []) {
    // The user's own comments, including ones an agent posts with the user's
    // credentials, never count.
    if (comment.user?.isMe || typeof comment.id !== "string") continue;
    result.push({
      id: `comment:${comment.id}`,
      kind: "comment",
      createdAt: comment.createdAt,
      actor: comment.user?.displayName ?? botName(comment.botActor) ?? comment.externalUser?.name ?? "Someone",
      url: isLinearURL(comment.url) ? comment.url : issue.url,
    });
  }
  for (const entry of issue.history?.nodes ?? []) {
    if (entry.actor?.isMe || typeof entry.id !== "string") continue;
    // Changes without a user come from integrations and automations.
    const actor = entry.actor?.displayName ?? botName(entry.botActor) ?? "Linear";
    if (entry.toStateId && entry.fromStateId !== entry.toStateId) {
      result.push({
        id: `status:${entry.id}`,
        kind: "status",
        createdAt: entry.createdAt,
        actor,
        url: issue.url,
        from: entry.fromState?.name ?? null,
        to: entry.toState?.name ?? null,
      });
    }
    if ((entry.fromAssigneeId ?? null) !== (entry.toAssigneeId ?? null)) {
      result.push({
        id: `assignee:${entry.id}`,
        kind: "assignee",
        createdAt: entry.createdAt,
        actor,
        url: issue.url,
        from: entry.fromAssignee?.displayName ?? null,
        to: entry.toAssignee?.displayName ?? null,
        toMe: entry.toAssignee?.isMe === true,
      });
    }
  }
  return result.filter((item) => typeof item.createdAt === "string").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The inbox page for the workspace with urlKey. */
export function inboxURL(urlKey: string): string {
  return `https://linear.app/${urlKey}/inbox`;
}
