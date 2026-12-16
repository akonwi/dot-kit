// Shows the number of unread notifications in the user's Linear inbox as a
// footer item, hidden when there are none, and adds commands to open the
// inbox and to refresh the count.
//
// Every session runs its own instance. They share one cache and a fetch lease
// (cache.ts), so Linear sees about one request per interval however many
// sessions are loaded.

import { join } from "node:path";
import { runPlugin, type FooterSegment, type Kit } from "./kit-plugin.ts";
import { SharedCache, type SharedState } from "./cache.ts";
import { fetchUnread, inboxURL, PAGE, type Fetcher, type FetchResult } from "./linear.ts";
import { TicketWatcher } from "./tickets.ts";

const MINUTE = 60_000;
export const INTERVAL_MS = 5 * MINUTE;
const WATCH_MS = 30_000;
const MANUAL_THROTTLE_MS = 30_000;
const AUTH_RETRY_MS = 60 * MINUTE;
const MAX_BACKOFF_MS = 30 * MINUTE;
const ITEM = "inbox";

export interface Options {
  /** Where the shared cache and lease live. */
  stateDir: string;
  /** The Linear personal API key, or undefined when it isn't set. */
  apiKey: string | undefined;
  fetcher?: Fetcher;
  now?: () => number;
  intervalMs?: number;
  /** How often each instance rereads the cache. */
  watchMs?: number;
  /** How often ticket activity is fetched. */
  ticketIntervalMs?: number;
}

/** The shared state after an attempt that ended with result. */
export function nextState(previous: SharedState, result: FetchResult, now: number, intervalMs: number): SharedState {
  const attempted = { ...previous, lastAttemptAt: now };
  switch (result.kind) {
    case "ok":
      return {
        ...attempted,
        status: "ok",
        unread: result.unread,
        hasMore: result.hasMore,
        urlKey: result.urlKey ?? previous.urlKey,
        lastSuccessAt: now,
        nextAttemptAt: now + intervalMs,
        failures: 0,
        error: null,
      };
    case "auth":
      return { ...attempted, status: "auth_required", nextAttemptAt: now + AUTH_RETRY_MS, failures: previous.failures + 1, error: "Linear rejected the API key" };
    case "rate_limited": {
      const failures = previous.failures + 1;
      return { ...attempted, status: "error", nextAttemptAt: now + Math.max(result.retryAfterMs ?? 0, backoff(failures)), failures, error: "rate limited" };
    }
    case "error": {
      const failures = previous.failures + 1;
      return { ...attempted, status: "error", nextAttemptAt: now + backoff(failures), failures, error: result.message };
    }
  }
}

function backoff(failures: number): number {
  return Math.min(MAX_BACKOFF_MS, MINUTE * 2 ** Math.max(0, failures - 1));
}

const label: FooterSegment = { text: "Linear ", style: { fg: "textSecondary" } };
const warning = (text: string): FooterSegment[] => [label, { text, style: { fg: "warningText" } }];

function count(state: SharedState): string {
  return state.hasMore ? `${PAGE}+` : String(state.unread ?? 0);
}

/**
 * What the footer shows, or null to hide it. A count appears only after a
 * successful check; an unknown count never reads as zero.
 */
export function footerContent(state: SharedState, now: number, intervalMs: number, hasKey: boolean): FooterSegment[] | null {
  if (!hasKey) return warning("no key");
  if (state.status === "auth_required") return warning("bad key");
  const fresh = state.lastSuccessAt !== null && now - state.lastSuccessAt <= 2 * intervalMs;
  if (fresh) {
    if (state.unread === 0 && !state.hasMore) return null;
    return [label, { text: count(state), style: { fg: "textPrimary", bold: true } }];
  }
  if (state.status === "error") return warning("!");
  if (state.lastSuccessAt !== null) return [label, { text: `${count(state)}~`, style: { fg: "textMuted", dim: true } }];
  return [label, { text: "…", style: { fg: "textMuted" } }];
}

export function createPlugin(options: Options) {
  const cache = new SharedCache(options.stateDir);
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? INTERVAL_MS;
  const watchMs = options.watchMs ?? WATCH_MS;
  const apiKey = options.apiKey?.trim() || undefined;

  return async (kit: Kit) => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticking: Promise<void> | null = null;
    let shown = "none";
    const stopping = new AbortController();
    const log = (message: string) => {
      if (!stopped) process.stderr.write(`linear-notifications: ${message}\n`);
    };
    const tickets = new TicketWatcher(kit, { stateDir: options.stateDir, apiKey, fetcher, now, intervalMs: options.ticketIntervalMs, log }, stopping.signal);

    async function render(): Promise<void> {
      const content = footerContent(cache.read(), now(), intervalMs, apiKey !== undefined);
      const key = content ? JSON.stringify(content) : "hidden";
      if (key === shown || stopped) return;
      if (content) await kit.footer.set(ITEM, content);
      else if (shown !== "none") await kit.footer.clear(ITEM);
      shown = key;
    }

    /** Asks Linear when due, or now when forced, unless another instance is asking. */
    async function refresh(force: boolean, signal?: AbortSignal): Promise<void> {
      if (!apiKey || stopped) return;
      const due = (state: SharedState) =>
        force ? state.lastAttemptAt === null || now() - state.lastAttemptAt >= MANUAL_THROTTLE_MS : now() >= state.nextAttemptAt;
      if (!due(cache.read())) return;
      const lease = cache.acquire(now());
      if (!lease) return;
      try {
        // Another instance may have finished an attempt since the first read.
        const previous = cache.read();
        if (!due(previous)) return;
        const signals = [stopping.signal, ...(signal ? [signal] : [])];
        const result = await fetchUnread(apiKey, fetcher, AbortSignal.any(signals));
        const next = nextState(previous, result, now(), intervalMs);
        cache.write(next);
        if (next.status === "auth_required" && previous.status !== "auth_required") {
          kit.ui.toast({
            title: "Linear rejected LINEAR_API_KEY",
            subtitle: "The Linear indicator retries hourly, or when you run linear-notifications.refresh.",
            variant: "warning",
            persistent: true,
          });
        }
      } finally {
        lease.release();
      }
    }

    function schedule(): void {
      if (stopped) return;
      const jitter = Math.round((Math.random() - 0.5) * 0.3 * watchMs);
      timer = setTimeout(() => void tick(), watchMs + jitter);
    }

    function tick(): Promise<void> {
      ticking ??= (async () => {
        try {
          await refresh(false);
          await render();
          tickets.heartbeat();
          await tickets.fetchIfDue(false);
          await tickets.deliver();
        } catch (error) {
          log(error instanceof Error ? error.message : "check failed");
        } finally {
          ticking = null;
          schedule();
        }
      })();
      return ticking;
    }

    await kit.commands.register({
      id: "refresh",
      description: "Check Linear for unread notifications and ticket activity now",
      category: "Linear",
      execute: async (_args, context) => {
        if (!apiKey) throw new Error("LINEAR_API_KEY isn't set in the Kit server's environment.");
        await refresh(true, context.signal);
        await render();
        await tickets.fetchIfDue(true);
        await tickets.deliver();
        const state = cache.read();
        if (state.status === "auth_required") throw new Error("Linear rejected LINEAR_API_KEY.");
        if (state.status === "error") throw new Error(`Couldn't check Linear: ${state.error ?? "unknown error"}.`);
      },
    });

    await kit.commands.register({
      id: "open",
      description: "Open your Linear inbox",
      category: "Linear",
      execute: async (_args, context) => {
        if (!cache.read().urlKey) await refresh(true, context.signal);
        const urlKey = cache.read().urlKey;
        if (!urlKey) throw new Error("Linear's workspace isn't known yet. Run linear-notifications.refresh first.");
        await kit.system.openUrl(inboxURL(urlKey), { signal: context.signal });
      },
    });

    await tickets.register();
    TicketWatcher.prune(options.stateDir, now());
    tickets.heartbeat();
    // A busy session gets pending activity as soon as its turn ends.
    kit.on("turn.completed", () => void tickets.deliver().catch(() => {}));
    await tickets.render();

    void tick();

    return async () => {
      stopped = true;
      clearTimeout(timer);
      stopping.abort();
      tickets.dispose();
      await ticking?.catch(() => {});
    };
  };
}

if (import.meta.main) {
  runPlugin(createPlugin({ stateDir: join(import.meta.dir, ".state"), apiKey: process.env.LINEAR_API_KEY }));
}
