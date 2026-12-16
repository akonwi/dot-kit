// Lets a session subscribe to Linear tickets with tools, and starts a turn when
// someone else comments on one, changes its status, or changes its assignee.
//
// Each session's subscriptions, and what it has been told, live in
// .state/sessions/<session>.json and survive reloads. Every live instance
// records its subscriptions under .state/watch; whichever instance holds the
// lease fetches activity for all of them in one request and writes it to
// .state/tickets.json. Each instance then delivers what its own session
// hasn't seen.

import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isTryLater, t, type FooterSegment, type Kit } from "./kit-plugin.ts";
import { acquireLease, readJSON, removeFile, writeJSON } from "./cache.ts";
import { fetchActivity, findTicket, IDENTIFIER, type Activity, type ActivityByIssue, type Fetcher, type Ticket } from "./linear.ts";

const MINUTE = 60_000;
export const TICKET_INTERVAL_MS = 2 * MINUTE;
const WATCH_TTL_MS = 3 * MINUTE;
/** Tickets one session may watch. */
export const MAX_SESSION_TICKETS = 10;
/** Tickets fetched in one request across all sessions. */
const MAX_TICKETS = 25;
const MAX_BACKOFF_MS = 30 * MINUTE;
const KEEP_DELIVERED = 500;
const SESSION_FILE_TTL_MS = 30 * 24 * 60 * MINUTE;
const ITEM = "ticket";

interface WatchFile {
  ticketIds: string[];
  heartbeatAt: number;
}

interface TicketsFile {
  activity: ActivityByIssue;
  /** Watched issues Linear no longer returns. */
  missing: string[];
  lastAttemptAt: number | null;
  nextAttemptAt: number;
  failures: number;
}

/** A ticket a session watches, and where its new activity starts. */
export interface Subscription extends Ticket {
  /** Activity at or after this time is new, unless delivered lists it. */
  cursor: string;
}

/** A session's subscriptions and what it has been told. */
export interface SessionFile {
  version: 2;
  tickets: Subscription[];
  delivered: string[];
}

export interface TicketOptions {
  stateDir: string;
  apiKey: string | undefined;
  fetcher: Fetcher;
  now: () => number;
  intervalMs?: number;
  log: (message: string) => void;
}

/** Activity the session hasn't been told about, oldest first. */
export function undelivered(activity: ActivityByIssue, session: SessionFile): { ticket: Subscription; item: Activity }[] {
  const delivered = new Set(session.delivered);
  return session.tickets
    .flatMap((ticket) =>
      (activity[ticket.id] ?? []).filter((item) => item.createdAt >= ticket.cursor && !delivered.has(item.id)).map((item) => ({ ticket, item })),
    )
    .sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
}

function describeActivity(item: Activity): string {
  switch (item.kind) {
    case "comment":
      return `- ${item.actor} commented: ${item.url}`;
    case "status":
      return `- ${item.actor} changed the status${item.from ? ` from ${item.from}` : ""} to ${item.to ?? "another status"}`;
    case "assignee": {
      const to = item.toMe ? "you" : (item.to ?? "nobody");
      return `- ${item.actor} changed the assignee${item.from ? ` from ${item.from}` : ""} to ${to}`;
    }
  }
}

/** The message that tells the session about entries, grouped by ticket. */
export function activityMessage(entries: { ticket: Ticket; item: Activity }[]): string {
  const lines = ["New activity from others on Linear tickets this session watches:"];
  const tickets = [...new Map(entries.map(({ ticket }) => [ticket.id, ticket])).values()];
  for (const ticket of tickets) {
    lines.push("", `${ticket.identifier} (${ticket.url}):`);
    for (const { item } of entries.filter((entry) => entry.ticket.id === ticket.id)) lines.push(describeActivity(item));
  }
  lines.push("", "Fetch the details you need, such as a comment's text, with the Linear tools, and decide whether it changes the work.");
  return lines.join("\n");
}

/** An idempotency key unique to the delivered items. */
export function deliveryKey(items: Activity[]): string {
  const hash = createHash("sha256");
  for (const id of items.map((item) => item.id).sort()) hash.update(id + "\n");
  return `linear-${hash.digest("hex").slice(0, 40)}`;
}

function backoff(failures: number): number {
  return Math.min(MAX_BACKOFF_MS, MINUTE * 2 ** Math.max(0, failures - 1));
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
}

function list(tickets: Ticket[]): string {
  return tickets.length === 0 ? "none" : tickets.map((ticket) => `${ticket.identifier} (${ticket.url})`).join(", ");
}

export class TicketWatcher {
  private pending = 0;
  private shown = "none";
  private delivering: Promise<void> | null = null;
  private changing: Promise<unknown> = Promise.resolve();
  private readonly intervalMs: number;
  private readonly watchPath: string;
  private readonly sessionPath: string;
  private readonly ticketsPath: string;

  constructor(
    private readonly kit: Kit,
    private readonly options: TicketOptions,
    private readonly signal: AbortSignal,
  ) {
    this.intervalMs = options.intervalMs ?? TICKET_INTERVAL_MS;
    const session = safeName(kit.session.id);
    this.watchPath = join(options.stateDir, "watch", `${session}.json`);
    this.sessionPath = join(options.stateDir, "sessions", `${session}.json`);
    this.ticketsPath = join(options.stateDir, "tickets.json");
  }

  /** Registers the watch and unwatch tools. */
  async register(): Promise<void> {
    await this.kit.tools.register({
      id: "watch",
      label: "Watch Linear tickets",
      description:
        "Subscribe this session to Linear tickets. When someone else comments on one, changes its status, or changes its assignee, " +
        "Kit starts a turn here that says who did what, with links. Activity from before the subscription isn't reported. " +
        `A session watches at most ${MAX_SESSION_TICKETS} tickets; subscriptions last until unwatched, across reloads.`,
      input: t.object({
        tickets: t.array(t.string({ pattern: IDENTIFIER, description: "A ticket identifier, such as CCA-2527" }), {
          minItems: 1,
          maxItems: MAX_SESSION_TICKETS,
        }),
      }),
      promptSnippet:
        "When you start working on a Linear ticket, call linear-notifications__watch with its identifier so you hear about " +
        "comments and status or assignee changes from others; unwatch it with linear-notifications__unwatch when the work is done.",
      execute: (input, context) => this.serialize(() => this.watch(input.tickets, context.signal)),
    });
    await this.kit.tools.register({
      id: "unwatch",
      label: "Unwatch Linear tickets",
      description: "Unsubscribe this session from Linear tickets it watches. Without tickets, unsubscribes from all of them.",
      input: t.object({
        tickets: t.optional(t.array(t.string({ pattern: IDENTIFIER }), { maxItems: MAX_SESSION_TICKETS })),
      }),
      execute: (input) => this.serialize(() => this.unwatch(input.tickets)),
    });
  }

  private serialize<T>(change: () => Promise<T>): Promise<T> {
    const next = this.changing.then(change, change);
    this.changing = next.catch(() => {});
    return next;
  }

  private readSession(): SessionFile {
    const file = readJSON<Partial<SessionFile>>(this.sessionPath);
    return file?.version === 2 && Array.isArray(file.tickets)
      ? { version: 2, tickets: file.tickets, delivered: Array.isArray(file.delivered) ? file.delivered : [] }
      : { version: 2, tickets: [], delivered: [] };
  }

  private writeSession(session: SessionFile): void {
    if (session.tickets.length === 0 && session.delivered.length === 0) removeFile(this.sessionPath);
    else writeJSON(this.sessionPath, session);
  }

  private async watch(identifiers: string[], signal: AbortSignal): Promise<string> {
    if (!this.options.apiKey) throw new Error("LINEAR_API_KEY isn't set in the Kit server's environment.");
    const session = this.readSession();
    const known = new Set(session.tickets.map((ticket) => ticket.identifier.toUpperCase()));
    const requested = [...new Set(identifiers.map((id) => id.toUpperCase()))];
    const added: Ticket[] = [];
    const notFound: string[] = [];
    for (const identifier of requested.filter((id) => !known.has(id))) {
      const result = await findTicket(this.options.apiKey, this.options.fetcher, identifier, AbortSignal.any([signal, this.signal]));
      if (result.kind === "auth") throw new Error("Linear rejected LINEAR_API_KEY.");
      if (result.kind === "rate_limited") throw new Error("Linear is rate limiting requests; try again later.");
      if (result.kind === "error") throw new Error(`Couldn't look up ${identifier} in Linear: ${result.message}.`);
      if (!result.ticket) notFound.push(identifier);
      else if (!session.tickets.some((ticket) => ticket.id === result.ticket!.id)) added.push(result.ticket);
    }
    if (session.tickets.length + added.length > MAX_SESSION_TICKETS) {
      throw new Error(`A session watches at most ${MAX_SESSION_TICKETS} tickets; it watches ${session.tickets.length}. Unwatch some first.`);
    }
    const cursor = new Date(this.options.now()).toISOString();
    session.tickets.push(...added.map((ticket) => ({ ...ticket, cursor })));
    this.writeSession(session);
    this.heartbeat();
    await this.render();
    const lines = [`Watching: ${list(session.tickets)}.`];
    if (added.length < requested.length - notFound.length) lines.push("Tickets already watched keep their subscription.");
    if (notFound.length > 0) lines.push(`Not found, or not visible to the API key: ${notFound.join(", ")}.`);
    return lines.join("\n");
  }

  private async unwatch(identifiers: string[] | undefined): Promise<string> {
    const session = this.readSession();
    const remove = identifiers?.length ? new Set(identifiers.map((id) => id.toUpperCase())) : null;
    const removed = session.tickets.filter((ticket) => !remove || remove.has(ticket.identifier.toUpperCase()));
    session.tickets = session.tickets.filter((ticket) => !removed.includes(ticket));
    if (session.tickets.length === 0) session.delivered = [];
    this.writeSession(session);
    this.heartbeat();
    await this.render();
    return `Stopped watching: ${removed.map((ticket) => ticket.identifier).join(", ") || "none"}.\nWatching: ${list(session.tickets)}.`;
  }

  /** Records which tickets this session watches, for whichever instance fetches. */
  heartbeat(): void {
    const ticketIds = this.readSession().tickets.map((ticket) => ticket.id);
    if (ticketIds.length > 0) writeJSON(this.watchPath, { ticketIds, heartbeatAt: this.options.now() } satisfies WatchFile);
    else removeFile(this.watchPath);
  }

  /** Fetches activity for every watched ticket when due, unless another instance is. */
  async fetchIfDue(force: boolean): Promise<void> {
    const apiKey = this.options.apiKey;
    if (!apiKey) return;
    const due = (file: TicketsFile) =>
      force ? file.lastAttemptAt === null || this.options.now() - file.lastAttemptAt >= 30_000 : this.options.now() >= file.nextAttemptAt;
    if (!due(this.readTickets())) return;
    const lease = acquireLease(join(this.options.stateDir, "tickets.lock"), this.options.now());
    if (!lease) return;
    try {
      const previous = this.readTickets();
      if (!due(previous)) return;
      const watched = this.watchedTickets();
      const missing = previous.missing.filter((id) => watched.includes(id));
      const tickets = watched.filter((id) => !missing.includes(id)).slice(0, MAX_TICKETS);
      const now = this.options.now();
      if (tickets.length === 0) {
        writeJSON(this.ticketsPath, { ...previous, activity: {}, missing, lastAttemptAt: now, nextAttemptAt: now + this.intervalMs } satisfies TicketsFile);
        return;
      }
      const result = await fetchActivity(apiKey, this.options.fetcher, tickets, this.signal);
      const after = this.options.now();
      if (result.kind === "ok") {
        writeJSON(this.ticketsPath, {
          activity: result.activity,
          missing: [...missing, ...result.missing],
          lastAttemptAt: after,
          nextAttemptAt: after + this.intervalMs,
          failures: 0,
        } satisfies TicketsFile);
        if (result.missing.length > 0) this.options.log(`Linear no longer returns ${result.missing.length} watched ticket(s)`);
      } else {
        const failures = previous.failures + 1;
        const wait = result.kind === "auth" ? 60 * MINUTE : Math.max(result.kind === "rate_limited" ? (result.retryAfterMs ?? 0) : 0, backoff(failures));
        writeJSON(this.ticketsPath, { ...previous, missing, lastAttemptAt: after, nextAttemptAt: after + wait, failures } satisfies TicketsFile);
        this.options.log(`couldn't fetch ticket activity: ${result.kind === "error" ? result.message : result.kind}`);
      }
    } finally {
      lease.release();
    }
  }

  private readTickets(): TicketsFile {
    const file = readJSON<Partial<TicketsFile>>(this.ticketsPath);
    return {
      activity: file?.activity ?? {},
      missing: Array.isArray(file?.missing) ? file.missing : [],
      lastAttemptAt: file?.lastAttemptAt ?? null,
      nextAttemptAt: file?.nextAttemptAt ?? 0,
      failures: file?.failures ?? 0,
    };
  }

  /** Issue IDs that live sessions watch. */
  private watchedTickets(): string[] {
    const dir = join(this.options.stateDir, "watch");
    const now = this.options.now();
    const ids = new Set<string>();
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const watch = readJSON<WatchFile>(join(dir, name));
      if (!watch || !Array.isArray(watch.ticketIds) || now - watch.heartbeatAt > WATCH_TTL_MS) {
        removeFile(join(dir, name));
        continue;
      }
      for (const id of watch.ticketIds) if (typeof id === "string") ids.add(id);
    }
    return [...ids];
  }

  /** Tells the session about new activity when it can start a turn. Serialized. */
  deliver(): Promise<void> {
    this.delivering ??= this.serialize(() => this.deliverOnce()).finally(() => (this.delivering = null));
    return this.delivering;
  }

  private async deliverOnce(): Promise<void> {
    if (this.signal.aborted) return;
    const session = this.readSession();
    const entries = undelivered(this.readTickets().activity, session);
    this.pending = entries.length;
    if (entries.length > 0) {
      const items = entries.map((entry) => entry.item);
      try {
        await this.kit.session.submitMessage(activityMessage(entries), { idempotencyKey: deliveryKey(items), signal: this.signal });
        const latest = new Map<string, string>();
        for (const { ticket, item } of entries) latest.set(ticket.id, item.createdAt);
        for (const ticket of session.tickets) {
          const cursor = latest.get(ticket.id);
          if (cursor && cursor > ticket.cursor) ticket.cursor = cursor;
        }
        session.delivered = [...session.delivered, ...items.map((item) => item.id)].slice(-KEEP_DELIVERED);
        this.writeSession(session);
        this.pending = 0;
      } catch (error) {
        // A busy session gets the activity after its turn; Kit doesn't queue it.
        if (!isTryLater(error, "session_busy") && !this.signal.aborted) {
          this.options.log(`couldn't tell the session about ticket activity: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
    }
    await this.render();
  }

  /** Shows the watched tickets, such as `CCA-1 +2`, and undelivered activity. */
  async render(): Promise<void> {
    if (this.signal.aborted) return;
    const tickets = this.readSession().tickets;
    const content: FooterSegment[] | null =
      tickets.length === 0
        ? null
        : [
            { text: tickets[0].identifier + (tickets.length > 1 ? ` +${tickets.length - 1}` : ""), style: { fg: "textSecondary" } },
            ...(this.pending > 0 ? [{ text: ` ${this.pending} new`, style: { fg: "textPrimary", bold: true } } as FooterSegment] : []),
          ];
    const key = content ? JSON.stringify(content) : "hidden";
    if (key === this.shown) return;
    if (content) await this.kit.footer.set(ITEM, content);
    else if (this.shown !== "none") await this.kit.footer.clear(ITEM);
    this.shown = key;
  }

  /** Stops fetching for this generation. The session keeps its subscriptions. */
  dispose(): void {
    removeFile(this.watchPath);
  }

  /** Removes records of sessions that aren't loaded and haven't changed for 30 days. */
  static prune(stateDir: string, now: number): void {
    const dir = join(stateDir, "sessions");
    try {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const live = readJSON<WatchFile>(join(stateDir, "watch", name));
        if (!live && now - statSync(path).mtimeMs > SESSION_FILE_TTL_MS) removeFile(path);
      }
    } catch {
      // No records yet.
    }
  }
}
