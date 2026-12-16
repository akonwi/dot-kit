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

/** Something another actor did on a ticket. */
export interface Activity {
  id: string;
  kind: "comment" | "status" | "assignee";
  createdAt: string;
  actor: string;
  url: string;
  from?: string | null;
  to?: string | null;
  toMe?: boolean;
}

/** Recent activity per issue ID, newest first. */
export type ActivityByIssue = Record<string, Activity[]>;

const COMMENTS = 20;
const HISTORY = 30;

/**
 * Fetches recent comments and status and assignee changes on issueIDs in one
 * request, leaving out what the API key's own user did. Asks for who did what
 * and links, never comment bodies.
 */
export async function fetchActivity(
  apiKey: string,
  fetcher: Fetcher,
  issueIDs: string[],
  signal?: AbortSignal,
): Promise<{ kind: "ok"; activity: ActivityByIssue; missing: string[] } | Exclude<GraphQLResult, { kind: "ok" }>> {
  const first = await fetchActivityOnce(apiKey, fetcher, issueIDs, signal);
  if (first.kind !== "error" || !first.paths?.length) return first.kind === "ok" ? { ...first, missing: [] } : first;
  // A deleted or inaccessible issue fails the whole request; leave it out.
  const missing = issueIDs.filter((_, index) => first.paths!.includes(`i${index}`));
  if (missing.length === 0) return first;
  const rest = issueIDs.filter((id) => !missing.includes(id));
  const second = await fetchActivityOnce(apiKey, fetcher, rest, signal);
  return second.kind === "ok" ? { ...second, missing } : second;
}

async function fetchActivityOnce(
  apiKey: string,
  fetcher: Fetcher,
  issueIDs: string[],
  signal?: AbortSignal,
): Promise<{ kind: "ok"; activity: ActivityByIssue } | Exclude<GraphQLResult, { kind: "ok" }>> {
  if (issueIDs.length === 0) return { kind: "ok", activity: {} };
  const actor = "actor { displayName isMe } botActor { name userDisplayName }";
  const parts = issueIDs.map(
    (_, index) => `i${index}: issue(id: $i${index}) {
    id url
    comments(first: ${COMMENTS}) { nodes { id createdAt url user { displayName isMe } botActor { name userDisplayName } externalUser { name } } }
    history(first: ${HISTORY}) { nodes { id createdAt ${actor} fromStateId toStateId fromState { name } toState { name }
      fromAssigneeId toAssigneeId fromAssignee { displayName } toAssignee { displayName isMe } } }
  }`,
  );
  const query = `query LinearTicketActivity(${issueIDs.map((_, index) => `$i${index}: String!`).join(", ")}) {
  ${parts.join("\n  ")}
}`;
  const variables = Object.fromEntries(issueIDs.map((id, index) => [`i${index}`, id]));
  const result = await graphql(apiKey, fetcher, query, variables, signal);
  if (result.kind !== "ok") return result;
  const activity: ActivityByIssue = {};
  issueIDs.forEach((id, index) => {
    const issue = result.data[`i${index}`];
    if (issue && isLinearURL(issue.url)) activity[id] = parseActivity(issue);
  });
  return { kind: "ok", activity };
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
