// Lets a session subscribe to Linear tickets and documents with tools, and
// starts a turn when someone else acts on one: comments on, changes the
// status or assignee of a ticket; comments on, resolves a comment thread on,
// or edits a document.
//
// Each session's subscriptions, and what it has been told, live in
// .state/sessions/<session>.json and survive reloads. Every live instance
// records its subscriptions under .state/watch; whichever instance holds the
// lease fetches activity for all of them in one request and writes it to
// .state/activity.json. Each instance then delivers what its own session
// hasn't seen.

import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isTryLater, t, type FooterSegment, type Kit } from "./kit-plugin.ts";
import { acquireLease, readJSON, removeFile, writeJSON } from "./cache.ts";
import {
  DOCUMENT_REFERENCE,
  documentKey,
  fetchActivity,
  findDocument,
  findTicket,
  IDENTIFIER,
  type Activity,
  type ActivityByIssue,
  type Fetcher,
  type LinearDocument,
  type Ticket,
} from "./linear.ts";

const MINUTE = 60_000;
export const TICKET_INTERVAL_MS = 2 * MINUTE;
const WATCH_TTL_MS = 3 * MINUTE;
/** Tickets and documents one session may watch, together. */
export const MAX_SUBSCRIPTIONS = 10;
/** Tickets and documents fetched in one request across all sessions. */
const MAX_TARGETS = 25;
const MAX_BACKOFF_MS = 30 * MINUTE;
const KEEP_DELIVERED = 500;
const SESSION_FILE_TTL_MS = 30 * 24 * 60 * MINUTE;
const ITEM = "ticket";

interface WatchFile {
  ticketIds: string[];
  documents?: { id: string; contentId: string }[];
  heartbeatAt: number;
}

interface ActivityFile {
  activity: ActivityByIssue;
  /** Watched tickets and documents Linear no longer returns. */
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

/** A document a session watches, and where its new activity starts. */
export interface DocumentSubscription extends LinearDocument {
  cursor: string;
}

/** A session's subscriptions and what it has been told. */
export interface SessionFile {
  version: 2;
  tickets: Subscription[];
  documents?: DocumentSubscription[];
  delivered: string[];
}

/** Something a session watches, as messages name it. */
export interface Target {
  id: string;
  label: string;
  url: string;
  cursor: string;
  kind: "ticket" | "document";
}

export interface TicketOptions {
  stateDir: string;
  apiKey: string | undefined;
  fetcher: Fetcher;
  now: () => number;
  intervalMs?: number;
  log: (message: string) => void;
}

function targets(session: SessionFile): Target[] {
  return [
    ...session.tickets.map((ticket) => ({ id: ticket.id, label: ticket.identifier, url: ticket.url, cursor: ticket.cursor, kind: "ticket" as const })),
    ...(session.documents ?? []).map((doc) => ({ id: doc.id, label: `Document "${doc.title}"`, url: doc.url, cursor: doc.cursor, kind: "document" as const })),
  ];
}

/** Activity the session hasn't been told about, oldest first. */
export function undelivered(activity: ActivityByIssue, session: SessionFile): { target: Target; item: Activity }[] {
  const delivered = new Set(session.delivered);
  return targets(session)
    .flatMap((target) =>
      (activity[target.id] ?? []).filter((item) => item.createdAt >= target.cursor && !delivered.has(item.id)).map((item) => ({ target, item })),
    )
    .sort((a, b) => a.item.createdAt.localeCompare(b.item.createdAt));
}

function describeActivity(item: Activity): string {
  switch (item.kind) {
    case "comment":
      return `- ${item.actor} ${item.reply ? "replied" : "commented"}: ${item.url}`;
    case "status":
      return `- ${item.actor} changed the status${item.from ? ` from ${item.from}` : ""} to ${item.to ?? "another status"}`;
    case "assignee": {
      const to = item.toMe ? "you" : (item.to ?? "nobody");
      return `- ${item.actor} changed the assignee${item.from ? ` from ${item.from}` : ""} to ${to}`;
    }
    case "resolved":
      return `- ${item.actor} resolved a comment thread: ${item.url}`;
    case "edit":
      return `- ${item.actor} edited the document`;
  }
}

/** The message that tells the session about entries, grouped by what they happened to. */
export function activityMessage(entries: { target: Pick<Target, "id" | "label" | "url">; item: Activity }[]): string {
  const lines = ["New activity from others on Linear tickets and documents this session watches:"];
  const watched = [...new Map(entries.map(({ target }) => [target.id, target])).values()];
  for (const target of watched) {
    lines.push("", `${target.label} (${target.url}):`);
    for (const { item } of entries.filter((entry) => entry.target.id === target.id)) lines.push(describeActivity(item));
  }
  lines.push("", "Fetch the details you need, such as a comment's text or a document's changes, with the Linear tools, and decide whether it changes the work.");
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

function list(session: SessionFile): string {
  const all = targets(session);
  return all.length === 0 ? "none" : all.map((target) => `${target.label} (${target.url})`).join(", ");
}

export class TicketWatcher {
  private pending = 0;
  private shown = "none";
  private delivering: Promise<void> | null = null;
  private changing: Promise<unknown> = Promise.resolve();
  private readonly intervalMs: number;
  private readonly watchPath: string;
  private readonly sessionPath: string;
  private readonly activityPath: string;

  constructor(
    private readonly kit: Kit,
    private readonly options: TicketOptions,
    private readonly signal: AbortSignal,
  ) {
    this.intervalMs = options.intervalMs ?? TICKET_INTERVAL_MS;
    const session = safeName(kit.session.id);
    this.watchPath = join(options.stateDir, "watch", `${session}.json`);
    this.sessionPath = join(options.stateDir, "sessions", `${session}.json`);
    this.activityPath = join(options.stateDir, "activity.json");
  }

  /** Registers the watch and unwatch tools. */
  async register(): Promise<void> {
    const documentReference = t.string({ pattern: DOCUMENT_REFERENCE, maxLength: 2048, description: "A document's URL, or the ID at the end of it" });
    await this.kit.tools.register({
      id: "watch",
      label: "Watch Linear tickets and documents",
      description:
        "Subscribe this session to Linear tickets and documents. Kit starts a turn here that says who did what, with links, " +
        "when someone else comments on a ticket or changes its status or assignee, or comments on a document, resolves one of " +
        "its comment threads, or edits it. Activity from before the subscription isn't reported. Give tickets, documents, or both. " +
        `A session watches at most ${MAX_SUBSCRIPTIONS} tickets and documents together; subscriptions last until unwatched, across reloads.`,
      input: t.object({
        tickets: t.optional(
          t.array(t.string({ pattern: IDENTIFIER, description: "A ticket identifier, such as CCA-2527" }), { maxItems: MAX_SUBSCRIPTIONS }),
        ),
        documents: t.optional(t.array(documentReference, { maxItems: MAX_SUBSCRIPTIONS })),
      }),
      promptSnippet:
        "When you start working on a Linear ticket, or on a Linear document such as a spec or plan, call " +
        "linear-notifications__watch with it so you hear about others' comments and changes; unwatch it with " +
        "linear-notifications__unwatch when the work is done.",
      execute: (input, context) => this.serialize(() => this.watch(input.tickets ?? [], input.documents ?? [], context.signal)),
    });
    await this.kit.tools.register({
      id: "unwatch",
      label: "Unwatch Linear tickets and documents",
      description: "Unsubscribe this session from Linear tickets and documents it watches. Without either, unsubscribes from everything.",
      input: t.object({
        tickets: t.optional(t.array(t.string({ pattern: IDENTIFIER }), { maxItems: MAX_SUBSCRIPTIONS })),
        documents: t.optional(t.array(documentReference, { maxItems: MAX_SUBSCRIPTIONS })),
      }),
      execute: (input) => this.serialize(() => this.unwatch(input.tickets, input.documents)),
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
      ? {
          version: 2,
          tickets: file.tickets,
          documents: Array.isArray(file.documents) ? file.documents : [],
          delivered: Array.isArray(file.delivered) ? file.delivered : [],
        }
      : { version: 2, tickets: [], documents: [], delivered: [] };
  }

  private writeSession(session: SessionFile): void {
    if (targets(session).length === 0 && session.delivered.length === 0) removeFile(this.sessionPath);
    else writeJSON(this.sessionPath, session);
  }

  private lookupFailure(result: { kind: "auth" | "rate_limited" | "error"; message?: string }, what: string): Error {
    if (result.kind === "auth") return new Error("Linear rejected LINEAR_API_KEY.");
    if (result.kind === "rate_limited") return new Error("Linear is rate limiting requests; try again later.");
    return new Error(`Couldn't look up ${what} in Linear: ${result.message}.`);
  }

  private async watch(identifiers: string[], references: string[], signal: AbortSignal): Promise<string> {
    const apiKey = this.options.apiKey;
    if (!apiKey) throw new Error("LINEAR_API_KEY isn't set in the Kit server's environment.");
    if (identifiers.length === 0 && references.length === 0) throw new Error("Give at least one ticket or document to watch.");
    const session = this.readSession();
    const documents = session.documents ?? [];
    const lookup = AbortSignal.any([signal, this.signal]);
    const notFound: string[] = [];
    let already = 0;

    const knownTickets = new Set(session.tickets.map((ticket) => ticket.identifier.toUpperCase()));
    const addedTickets: Ticket[] = [];
    for (const identifier of [...new Set(identifiers.map((id) => id.toUpperCase()))]) {
      if (knownTickets.has(identifier)) {
        already++;
        continue;
      }
      const result = await findTicket(apiKey, this.options.fetcher, identifier, lookup);
      if (result.kind !== "ok") throw this.lookupFailure(result, identifier);
      if (!result.ticket) notFound.push(identifier);
      else if (session.tickets.some((ticket) => ticket.id === result.ticket!.id) || addedTickets.some((ticket) => ticket.id === result.ticket!.id)) already++;
      else addedTickets.push(result.ticket);
    }

    const addedDocuments: LinearDocument[] = [];
    for (const reference of [...new Set(references)]) {
      const key = documentKey(reference);
      if (!key) {
        notFound.push(reference);
        continue;
      }
      if (documents.some((doc) => doc.slugId === key || doc.id === key)) {
        already++;
        continue;
      }
      const result = await findDocument(apiKey, this.options.fetcher, key, lookup);
      if (result.kind !== "ok") throw this.lookupFailure(result, reference);
      if (!result.document) notFound.push(reference);
      else if (documents.some((doc) => doc.id === result.document!.id) || addedDocuments.some((doc) => doc.id === result.document!.id)) already++;
      else addedDocuments.push(result.document);
    }

    const total = targets(session).length + addedTickets.length + addedDocuments.length;
    if (total > MAX_SUBSCRIPTIONS) {
      throw new Error(
        `A session watches at most ${MAX_SUBSCRIPTIONS} tickets and documents together; it watches ${targets(session).length}. Unwatch some first.`,
      );
    }
    const cursor = new Date(this.options.now()).toISOString();
    session.tickets.push(...addedTickets.map((ticket) => ({ ...ticket, cursor })));
    session.documents = [...documents, ...addedDocuments.map((doc) => ({ ...doc, cursor }))];
    this.writeSession(session);
    this.heartbeat();
    await this.render();
    const lines = [`Watching: ${list(session)}.`];
    if (already > 0) lines.push("Tickets and documents already watched keep their subscription.");
    if (notFound.length > 0) lines.push(`Not found, or not visible to the API key: ${notFound.join(", ")}.`);
    return lines.join("\n");
  }

  private async unwatch(identifiers: string[] | undefined, references: string[] | undefined): Promise<string> {
    const session = this.readSession();
    const everything = !identifiers?.length && !references?.length;
    const tickets = new Set((identifiers ?? []).map((id) => id.toUpperCase()));
    const keys = new Set((references ?? []).map(documentKey).filter((key): key is string => key !== null));
    const removedTickets = session.tickets.filter((ticket) => everything || tickets.has(ticket.identifier.toUpperCase()));
    const removedDocuments = (session.documents ?? []).filter((doc) => everything || keys.has(doc.slugId) || keys.has(doc.id));
    session.tickets = session.tickets.filter((ticket) => !removedTickets.includes(ticket));
    session.documents = (session.documents ?? []).filter((doc) => !removedDocuments.includes(doc));
    if (targets(session).length === 0) session.delivered = [];
    this.writeSession(session);
    this.heartbeat();
    await this.render();
    const removed = [...removedTickets.map((ticket) => ticket.identifier), ...removedDocuments.map((doc) => `document "${doc.title}"`)];
    return `Stopped watching: ${removed.join(", ") || "none"}.\nWatching: ${list(session)}.`;
  }

  /** Records what this session watches, for whichever instance fetches. */
  heartbeat(): void {
    const session = this.readSession();
    const ticketIds = session.tickets.map((ticket) => ticket.id);
    const documents = (session.documents ?? []).map((doc) => ({ id: doc.id, contentId: doc.contentId }));
    if (ticketIds.length + documents.length > 0) {
      writeJSON(this.watchPath, { ticketIds, documents, heartbeatAt: this.options.now() } satisfies WatchFile);
    } else {
      removeFile(this.watchPath);
    }
  }

  /** Fetches activity for everything watched when due, unless another instance is. */
  async fetchIfDue(force: boolean): Promise<void> {
    const apiKey = this.options.apiKey;
    if (!apiKey) return;
    const due = (file: ActivityFile) =>
      force ? file.lastAttemptAt === null || this.options.now() - file.lastAttemptAt >= 30_000 : this.options.now() >= file.nextAttemptAt;
    if (!due(this.readActivity())) return;
    const lease = acquireLease(join(this.options.stateDir, "activity.lock"), this.options.now());
    if (!lease) return;
    try {
      const previous = this.readActivity();
      if (!due(previous)) return;
      const watched = this.watched();
      const watchedIds = [...watched.issues, ...watched.documents.map((doc) => doc.id)];
      const missing = previous.missing.filter((id) => watchedIds.includes(id));
      const issues = watched.issues.filter((id) => !missing.includes(id)).slice(0, MAX_TARGETS);
      const documents = watched.documents.filter((doc) => !missing.includes(doc.id)).slice(0, MAX_TARGETS - issues.length);
      const now = this.options.now();
      if (issues.length + documents.length === 0) {
        writeJSON(this.activityPath, { ...previous, activity: {}, missing, lastAttemptAt: now, nextAttemptAt: now + this.intervalMs } satisfies ActivityFile);
        return;
      }
      const result = await fetchActivity(apiKey, this.options.fetcher, { issues, documents }, this.signal, now);
      const after = this.options.now();
      if (result.kind === "ok") {
        writeJSON(this.activityPath, {
          activity: result.activity,
          missing: [...missing, ...result.missing],
          lastAttemptAt: after,
          nextAttemptAt: after + this.intervalMs,
          failures: 0,
        } satisfies ActivityFile);
        if (result.missing.length > 0) this.options.log(`Linear no longer returns ${result.missing.length} watched ticket(s) or document(s)`);
      } else {
        const failures = previous.failures + 1;
        const wait = result.kind === "auth" ? 60 * MINUTE : Math.max(result.kind === "rate_limited" ? (result.retryAfterMs ?? 0) : 0, backoff(failures));
        writeJSON(this.activityPath, { ...previous, missing, lastAttemptAt: after, nextAttemptAt: after + wait, failures } satisfies ActivityFile);
        this.options.log(`couldn't fetch watched activity: ${result.kind === "error" ? result.message : result.kind}`);
      }
    } finally {
      lease.release();
    }
  }

  private readActivity(): ActivityFile {
    const file = readJSON<Partial<ActivityFile>>(this.activityPath);
    return {
      activity: file?.activity ?? {},
      missing: Array.isArray(file?.missing) ? file.missing : [],
      lastAttemptAt: file?.lastAttemptAt ?? null,
      nextAttemptAt: file?.nextAttemptAt ?? 0,
      failures: file?.failures ?? 0,
    };
  }

  /** Tickets and documents that live sessions watch. */
  private watched(): { issues: string[]; documents: { id: string; contentId: string }[] } {
    const dir = join(this.options.stateDir, "watch");
    const now = this.options.now();
    const issues = new Set<string>();
    const documents = new Map<string, string>();
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return { issues: [], documents: [] };
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const watch = readJSON<WatchFile>(join(dir, name));
      if (!watch || !Array.isArray(watch.ticketIds) || now - watch.heartbeatAt > WATCH_TTL_MS) {
        removeFile(join(dir, name));
        continue;
      }
      for (const id of watch.ticketIds) if (typeof id === "string") issues.add(id);
      for (const doc of watch.documents ?? []) if (typeof doc?.id === "string" && typeof doc?.contentId === "string") documents.set(doc.id, doc.contentId);
    }
    return { issues: [...issues], documents: [...documents].map(([id, contentId]) => ({ id, contentId })) };
  }

  /** Tells the session about new activity when it can start a turn. Serialized. */
  deliver(): Promise<void> {
    this.delivering ??= this.serialize(() => this.deliverOnce()).finally(() => (this.delivering = null));
    return this.delivering;
  }

  private async deliverOnce(): Promise<void> {
    if (this.signal.aborted) return;
    const session = this.readSession();
    const entries = undelivered(this.readActivity().activity, session);
    // Documents stay out of the footer, so only ticket activity counts there.
    this.pending = entries.filter((entry) => entry.target.kind === "ticket").length;
    if (entries.length > 0) {
      const items = entries.map((entry) => entry.item);
      try {
        await this.kit.session.submitMessage(activityMessage(entries), { idempotencyKey: deliveryKey(items), signal: this.signal });
        const latest = new Map<string, string>();
        for (const { target, item } of entries) latest.set(target.id, item.createdAt);
        for (const subscription of [...session.tickets, ...(session.documents ?? [])]) {
          const cursor = latest.get(subscription.id);
          if (cursor && cursor > subscription.cursor) subscription.cursor = cursor;
        }
        session.delivered = [...session.delivered, ...items.map((item) => item.id)].slice(-KEEP_DELIVERED);
        this.writeSession(session);
        this.pending = 0;
      } catch (error) {
        // A busy session gets the activity after its turn; Kit doesn't queue it.
        if (!isTryLater(error, "session_busy") && !this.signal.aborted) {
          this.options.log(`couldn't tell the session about watched activity: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
    }
    await this.render();
  }

  /** Shows the watched tickets, such as `CCA-1 +2`, and their undelivered activity. Documents stay out. */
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
