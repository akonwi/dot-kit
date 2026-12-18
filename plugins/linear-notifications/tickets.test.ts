import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KitError } from "./kit-plugin.ts";
import { startTestPlugin } from "./kit-plugin-testing.ts";
import { createPlugin } from "./plugin.ts";
import { parseActivity, type Activity, type Fetcher } from "./linear.ts";
import { activityMessage, deliveryKey, undelivered } from "./tickets.ts";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "linear-tickets-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ISSUE = { id: "issue-1", identifier: "CCA-1", url: "https://linear.app/acme/issue/CCA-1/fix-it" };
const me = { displayName: "me", isMe: true };
const jane = { displayName: "jane", isMe: false };

describe("parseActivity", () => {
  const issue = {
    url: ISSUE.url,
    comments: {
      nodes: [
        { id: "c1", createdAt: "2026-01-01T00:00:03.000Z", url: `${ISSUE.url}#comment-c1`, user: jane },
        { id: "c2", createdAt: "2026-01-01T00:00:04.000Z", url: `${ISSUE.url}#comment-c2`, user: me },
        { id: "c3", createdAt: "2026-01-01T00:00:05.000Z", url: `${ISSUE.url}#comment-c3`, user: null, botActor: { name: "GitHub" } },
      ],
    },
    history: {
      nodes: [
        { id: "h1", createdAt: "2026-01-01T00:00:01.000Z", actor: me, fromStateId: "a", toStateId: "b" },
        {
          id: "h2",
          createdAt: "2026-01-01T00:00:02.000Z",
          actor: null,
          botActor: { name: "GitHub" },
          fromStateId: "b",
          toStateId: "c",
          fromState: { name: "In Progress" },
          toState: { name: "In Review" },
        },
        { id: "h3", createdAt: "2026-01-01T00:00:06.000Z", actor: jane, fromAssigneeId: null, toAssigneeId: "me", toAssignee: { displayName: "me", isMe: true } },
        { id: "h4", createdAt: "2026-01-01T00:00:07.000Z", actor: jane, fromStateId: "c", toStateId: "c", fromAssigneeId: "x", toAssigneeId: "x" },
      ],
    },
  };

  test("keeps others' comments, status and assignee changes, newest first", () => {
    expect(parseActivity(issue).map((item) => [item.id, item.actor])).toEqual([
      ["assignee:h3", "jane"],
      ["comment:c3", "GitHub"],
      ["comment:c1", "jane"],
      ["status:h2", "GitHub"],
    ]);
  });

  test("describes each kind with who and a link, grouped by ticket, without comment text", () => {
    const other = { id: "issue-2", identifier: "CCA-2", url: "https://linear.app/acme/issue/CCA-2/other" };
    const items = parseActivity(issue).reverse();
    const ticket = { ...ISSUE, label: ISSUE.identifier };
    const entries = [...items.slice(0, 2).map((item) => ({ target: ticket, item })), { target: { ...other, label: other.identifier }, item: items[2] }];
    expect(activityMessage(entries)).toBe(
      [
        "New activity from others on Linear tickets and documents this session watches:",
        "",
        `CCA-1 (${ISSUE.url}):`,
        "- GitHub changed the status from In Progress to In Review",
        `- jane commented: ${ISSUE.url}#comment-c1`,
        "",
        `CCA-2 (${other.url}):`,
        `- GitHub commented: ${ISSUE.url}#comment-c3`,
        "",
        "Fetch the details you need, such as a comment's text or a document's changes, with the Linear tools, and decide whether it changes the work.",
      ].join("\n"),
    );
  });
});

describe("delivery bookkeeping", () => {
  const item = (id: string, createdAt: string): Activity => ({ id, kind: "comment", createdAt, actor: "jane", url: ISSUE.url });
  test("skips activity before each ticket's cursor and already delivered", () => {
    const activity = {
      [ISSUE.id]: [item("c", "2026-01-01T00:00:03.000Z"), item("b", "2026-01-01T00:00:02.000Z"), item("a", "2026-01-01T00:00:01.000Z")],
      "issue-2": [item("d", "2026-01-01T00:00:01.500Z")],
      "issue-3": [item("e", "2026-01-01T00:00:09.000Z")],
    };
    const session = {
      version: 2 as const,
      tickets: [
        { ...ISSUE, cursor: "2026-01-01T00:00:02.000Z" },
        { id: "issue-2", identifier: "CCA-2", url: ISSUE.url, cursor: "2026-01-01T00:00:00.000Z" },
      ],
      delivered: ["b"],
    };
    expect(undelivered(activity, session).map((entry) => entry.item.id)).toEqual(["d", "c"]);
  });
  test("keys a delivery by its items, in any order", () => {
    const a = item("a", "1"), b = item("b", "2");
    expect(deliveryKey([a, b])).toBe(deliveryKey([b, a]));
    expect(deliveryKey([a])).not.toBe(deliveryKey([a, b]));
    expect(deliveryKey([a])).toMatch(/^linear-[0-9a-f]{40}$/);
  });
});

/** A fake Linear API whose ticket activity a test can change. */
function fakeLinear() {
  const api = { comments: [] as any[], requests: { find: 0, activity: 0 }, gone: new Set<string>() };
  const fetcher: Fetcher = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body as string);
    if (query.includes("LinearNotificationsUnread")) {
      return Response.json({ data: { inboxNotifications: { nodes: [], pageInfo: { hasNextPage: false } }, organization: { urlKey: "acme" } } });
    }
    if (query.includes("LinearFindTicket")) {
      api.requests.find++;
      if (variables.id === "CCA-1") return Response.json({ data: { issue: ISSUE } });
      return Response.json({ data: null, errors: [{ message: "Entity not found", path: ["issue"], extensions: { code: "INPUT_ERROR" } }] });
    }
    api.requests.activity++;
    const failed = Object.entries(variables).filter(([, id]) => api.gone.has(id as string));
    if (failed.length > 0) {
      return Response.json({ data: null, errors: failed.map(([alias]) => ({ message: "Entity not found", path: [alias], extensions: { code: "INPUT_ERROR" } })) });
    }
    const data: Record<string, unknown> = {};
    for (const [alias, id] of Object.entries(variables)) {
      data[alias] = { id, url: ISSUE.url, comments: { nodes: id === ISSUE.id ? api.comments : [] }, history: { nodes: [] } };
    }
    return Response.json({ data });
  };
  return { api, fetcher };
}

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const comment = (id: string, at: number, user = jane) => ({ id, createdAt: new Date(at).toISOString(), url: `${ISSUE.url}#comment-${id}`, user });
const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text).join("");

describe("ticket subscriptions", () => {
  test("registers watch and unwatch tools", async () => {
    const { fetcher } = fakeLinear();
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => T0, watchMs: 3_600_000 }));
    expect([...kit.tools.keys()]).toEqual(["watch", "unwatch"]);
    expect(kit.tools.get("watch")?.inputSchema).toEqual({
      type: "object",
      properties: {
        tickets: {
          type: "array",
          items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]{0,9}-[0-9]{1,9}$", description: "A ticket identifier, such as CCA-2527" },
          maxItems: 10,
        },
        documents: {
          type: "array",
          items: {
            type: "string",
            pattern: "^(https://linear\\.app/\\S+|[A-Za-z0-9-]{6,64})$",
            maxLength: 2048,
            description: "A document's URL, or the ID at the end of it",
          },
          maxItems: 10,
        },
      },
      required: [],
      additionalProperties: false,
    });
    await kit.shutdown();
  });

  test("watching starts a turn for new activity by others and holds it while the session is busy", async () => {
    const { api, fetcher } = fakeLinear();
    api.comments = [comment("old", T0 - 60_000)];
    let clock = T0;
    let busy = false;
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => clock, watchMs: 3_600_000 }), {
      pluginId: "linear-notifications",
      session: { id: "session_a", name: null },
      respond: (method) => {
        if (method === "kit/session/submit-message" && busy) throw new KitError(-32006, "Session is busy", { reason: "session_busy" });
        return undefined;
      },
    });
    expect(kit.footer.has("ticket")).toBe(false);
    expect(text(await kit.callTool("watch", { tickets: ["cca-1", "CCA-404"] }))).toBe(
      `Watching: CCA-1 (${ISSUE.url}).\nNot found, or not visible to the API key: CCA-404.`,
    );
    expect(kit.footer.get("ticket")).toEqual([{ text: "CCA-1", style: { fg: "textSecondary" } }]);
    await kit.runCommand("refresh");
    expect(kit.messages).toEqual([]); // Activity from before the subscription is not replayed.

    clock += 60_000;
    api.comments = [comment("mine", clock - 2_000, me), comment("new", clock - 1_000), ...api.comments];
    busy = true;
    await kit.runCommand("refresh");
    expect(kit.messages).toEqual([]);
    expect(kit.footer.get("ticket")?.[1]).toEqual({ text: " 1 new", style: { fg: "textPrimary", bold: true } });

    busy = false;
    await kit.emit("turn.completed", { sessionId: "session_a", turn: { id: "turn_1", messages: [] } });
    await kit.settle();
    expect(kit.messages).toHaveLength(1);
    expect(kit.messages[0].text).toContain(`- jane commented: ${ISSUE.url}#comment-new`);
    expect(kit.messages[0].text).not.toContain("comment-mine");
    expect(kit.messages[0].idempotencyKey).toMatch(/^linear-/);
    expect(kit.footer.get("ticket")).toHaveLength(1);

    clock += 60_000;
    await kit.runCommand("refresh");
    expect(kit.messages).toHaveLength(1); // Delivered once.

    expect(text(await kit.callTool("unwatch", {}))).toBe("Stopped watching: CCA-1.\nWatching: none.");
    expect(kit.footer.has("ticket")).toBe(false);
    await kit.shutdown();
  });

  test("subscriptions survive a reload without repeating delivered activity", async () => {
    const { api, fetcher } = fakeLinear();
    let clock = T0;
    const options = { stateDir: dir, apiKey: "k", fetcher, now: () => clock, watchMs: 3_600_000 };
    const start = () => startTestPlugin(createPlugin(options), { session: { id: "session_a", name: null } });
    const first = await start();
    await first.callTool("watch", { tickets: ["CCA-1"] });
    clock += 60_000;
    api.comments = [comment("new", clock - 1_000)];
    await first.runCommand("refresh");
    expect(first.messages).toHaveLength(1);
    await first.shutdown();

    clock += 60_000;
    const second = await start();
    expect(second.footer.get("ticket")?.[0].text).toBe("CCA-1");
    api.comments = [comment("newer", clock - 1_000), ...api.comments];
    await second.runCommand("refresh");
    expect(second.messages).toHaveLength(1);
    expect(second.messages[0].text).toContain("comment-newer");
    expect(second.messages[0].text).not.toContain("comment-new\n");
    await second.shutdown();
  });

  test("sessions share one activity request, and a vanished ticket doesn't block the others", async () => {
    const { api, fetcher } = fakeLinear();
    let clock = T0;
    const options = { stateDir: dir, apiKey: "k", fetcher, now: () => clock, watchMs: 3_600_000 };
    const a = await startTestPlugin(createPlugin(options), { session: { id: "session_a", name: null } });
    const b = await startTestPlugin(createPlugin(options), { session: { id: "session_b", name: null } });
    await a.callTool("watch", { tickets: ["CCA-1"] });
    await b.callTool("watch", { tickets: ["CCA-1"] });
    writeFileSync(join(dir, "watch", "session_c.json"), JSON.stringify({ ticketIds: ["issue-gone"], heartbeatAt: T0 }));
    api.gone.add("issue-gone");
    clock += 60_000;
    api.comments = [comment("new", clock - 1_000)];
    const before = api.requests.activity;
    await a.runCommand("refresh");
    await b.runCommand("refresh"); // Within the 30-second manual throttle: reuses a's fetch.
    expect(api.requests.activity - before).toBe(2); // One failure naming the vanished ticket, one retry without it.
    expect(a.messages).toHaveLength(1);
    expect(b.messages).toHaveLength(1);

    clock += 60_000;
    await a.runCommand("refresh");
    expect(api.requests.activity - before).toBe(3); // The vanished ticket is left out from now on.
    await a.shutdown();
    await b.shutdown();
  });

  test("caps a session's subscriptions", async () => {
    const { fetcher } = fakeLinear();
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => T0, watchMs: 3_600_000 }), {
      session: { id: "session_a", name: null },
    });
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", "session_a.json"),
      JSON.stringify({
        version: 2,
        tickets: Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, identifier: `X-${i}`, url: ISSUE.url, cursor: "" })),
        delivered: [],
      }),
    );
    await expect(kit.callTool("watch", { tickets: ["CCA-1"] })).rejects.toThrow("at most 10 tickets");
    await kit.shutdown();
  });
});
