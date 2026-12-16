import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPlugin } from "./kit-plugin-testing.ts";
import { EMPTY, SharedCache, type SharedState } from "./cache.ts";
import { createPlugin, footerContent, nextState, INTERVAL_MS } from "./plugin.ts";
import { fetchUnread, type Fetcher } from "./linear.ts";

const MINUTE = 60_000;
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "linear-notifications-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function linear(unread: number, hasNextPage = false, urlKey = "acme"): Fetcher {
  return async () =>
    Response.json({
      data: {
        inboxNotifications: { nodes: Array.from({ length: unread }, (_, i) => ({ id: `n${i}` })), pageInfo: { hasNextPage } },
        organization: { urlKey },
      },
    });
}

const state = (patch: Partial<SharedState>): SharedState => ({ ...EMPTY, ...patch });

describe("footerContent", () => {
  const now = 100 * MINUTE;
  test("shows a fresh count in bold", () => {
    expect(footerContent(state({ status: "ok", unread: 3, lastSuccessAt: now }), now, INTERVAL_MS, true)).toEqual([
      { text: "Linear ", style: { fg: "textSecondary" } },
      { text: "3", style: { fg: "textPrimary", bold: true } },
    ]);
  });
  test("hides a fresh zero", () => {
    expect(footerContent(state({ status: "ok", unread: 0, lastSuccessAt: now }), now, INTERVAL_MS, true)).toBeNull();
  });
  test("shows 50+ when there are more pages", () => {
    expect(footerContent(state({ status: "ok", unread: 50, hasMore: true, lastSuccessAt: now }), now, INTERVAL_MS, true)?.[1].text).toBe("50+");
  });
  test("marks an old count stale, including zero", () => {
    expect(footerContent(state({ status: "ok", unread: 0, lastSuccessAt: now - 11 * MINUTE }), now, INTERVAL_MS, true)?.[1]).toEqual({
      text: "0~",
      style: { fg: "textMuted", dim: true },
    });
  });
  test("keeps a recent count through a transient error", () => {
    expect(footerContent(state({ status: "error", unread: 2, lastSuccessAt: now - 6 * MINUTE }), now, INTERVAL_MS, true)?.[1].text).toBe("2");
  });
  test("shows ! for an error without a recent count", () => {
    expect(footerContent(state({ status: "error" }), now, INTERVAL_MS, true)?.[1]).toEqual({ text: "!", style: { fg: "warningText" } });
  });
  test("shows the key problems and the never-checked state", () => {
    expect(footerContent(EMPTY, now, INTERVAL_MS, false)?.[1].text).toBe("no key");
    expect(footerContent(state({ status: "auth_required", unread: 4, lastSuccessAt: now }), now, INTERVAL_MS, true)?.[1].text).toBe("bad key");
    expect(footerContent(EMPTY, now, INTERVAL_MS, true)?.[1]).toEqual({ text: "…", style: { fg: "textMuted" } });
  });
});

describe("nextState", () => {
  test("schedules the next check an interval after success", () => {
    const next = nextState(state({ failures: 3, urlKey: "old" }), { kind: "ok", unread: 1, hasMore: false, urlKey: null }, 1000, INTERVAL_MS);
    expect(next).toMatchObject({ status: "ok", unread: 1, urlKey: "old", failures: 0, lastSuccessAt: 1000, nextAttemptAt: 1000 + INTERVAL_MS });
  });
  test("backs off exponentially up to 30 minutes", () => {
    const delays = [0, 1, 2, 5, 9].map((failures) => nextState(state({ failures }), { kind: "error", message: "HTTP 502" }, 0, INTERVAL_MS).nextAttemptAt);
    expect(delays).toEqual([1, 2, 4, 30, 30].map((m) => m * MINUTE));
  });
  test("honors Retry-After", () => {
    expect(nextState(EMPTY, { kind: "rate_limited", retryAfterMs: 20 * MINUTE }, 0, INTERVAL_MS).nextAttemptAt).toBe(20 * MINUTE);
  });
  test("waits an hour after the key is rejected", () => {
    expect(nextState(EMPTY, { kind: "auth" }, 0, INTERVAL_MS)).toMatchObject({ status: "auth_required", nextAttemptAt: 60 * MINUTE });
  });
});

describe("fetchUnread", () => {
  test("sends the key without Bearer and asks only for IDs", async () => {
    let sent: RequestInit | undefined;
    const result = await fetchUnread("lin_api_x", async (_url, init) => ((sent = init), linear(2)("", init)));
    expect(result).toEqual({ kind: "ok", unread: 2, hasMore: false, urlKey: "acme" });
    expect((sent!.headers as Record<string, string>).Authorization).toBe("lin_api_x");
    expect(JSON.parse(sent!.body as string).query).not.toMatch(/title|body|content/);
  });
  test("classifies failures", async () => {
    expect(await fetchUnread("k", async () => new Response("", { status: 401 }))).toEqual({ kind: "auth" });
    expect(
      await fetchUnread("k", async () => Response.json({ errors: [{ extensions: { code: "AUTHENTICATION_ERROR" } }] }, { status: 400 })),
    ).toEqual({ kind: "auth" });
    expect(await fetchUnread("k", async () => new Response("", { status: 429, headers: { "Retry-After": "90" } }))).toEqual({
      kind: "rate_limited",
      retryAfterMs: 90_000,
    });
    expect(await fetchUnread("k", async () => new Response("", { status: 503 }))).toEqual({ kind: "error", message: "HTTP 503" });
    expect(await fetchUnread("k", async () => Promise.reject(new TypeError("offline")))).toEqual({ kind: "error", message: "network: TypeError" });
  });
});

describe("SharedCache", () => {
  test("gives the lease to one holder at a time and reclaims abandoned ones", () => {
    const cache = new SharedCache(dir);
    const lease = cache.acquire(0);
    expect(lease).not.toBeNull();
    expect(cache.acquire(0)).toBeNull();
    lease!.release();
    expect(cache.acquire(0)).not.toBeNull();
    writeFileSync(join(dir, "fetch.lock"), JSON.stringify({ pid: 999_999_999, token: "dead", expiresAt: 1e15 }));
    expect(cache.acquire(0)).not.toBeNull();
  });
});

describe("plugin", () => {
  test("shows the count, hides zero, and opens the inbox", async () => {
    let unread = 3;
    let requests = 0;
    const fetcher: Fetcher = async (url, init) => (requests++, linear(unread)(url, init));
    let clock = 0;
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => clock, watchMs: 60_000 }), {
      pluginId: "linear-notifications",
    });
    await kit.settle();
    await Bun.sleep(10);
    expect(kit.footer.get("inbox")?.[1].text).toBe("3");
    expect([...kit.commands.keys()]).toEqual(["refresh", "open"]);

    unread = 0;
    clock += 10_000; // Inside the manual-refresh throttle.
    await kit.runCommand("refresh");
    expect(requests).toBe(1);
    clock += MINUTE;
    await kit.runCommand("refresh");
    expect(requests).toBe(2);
    expect(kit.footer.has("inbox")).toBe(false);

    await kit.runCommand("open");
    expect(kit.urls).toEqual(["https://linear.app/acme/inbox"]);
    await kit.shutdown();
  });

  test("instances share one check", async () => {
    let requests = 0;
    const fetcher: Fetcher = async (url, init) => (requests++, linear(1)(url, init));
    const options = { stateDir: dir, apiKey: "k", fetcher, now: () => 0, watchMs: 60_000 };
    const a = await startTestPlugin(createPlugin(options));
    await Bun.sleep(10);
    const b = await startTestPlugin(createPlugin(options));
    await Bun.sleep(10);
    expect(requests).toBe(1);
    expect(b.footer.get("inbox")?.[1].text).toBe("1");
    await a.shutdown();
    await b.shutdown();
  });

  test("never asks Linear without a key", async () => {
    let requests = 0;
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "", fetcher: async () => (requests++, new Response()), watchMs: 60_000 }));
    await Bun.sleep(10);
    expect(kit.footer.get("inbox")?.[1].text).toBe("no key");
    await expect(kit.runCommand("refresh")).rejects.toThrow("LINEAR_API_KEY");
    expect(requests).toBe(0);
    await kit.shutdown();
  });
});
