import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPlugin } from "./kit-plugin-testing.ts";
import { createPlugin } from "./plugin.ts";
import { documentKey, fetchActivity, parseDocumentActivity, type Fetcher } from "./linear.ts";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "linear-documents-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const DOC_URL = "https://linear.app/acme/document/launch-plan-d0e53c4266e0";
const DOC = { id: "doc-1", slugId: "d0e53c4266e0", documentContentId: "content-1", title: "Launch\u0007 plan", url: DOC_URL };
const ME = "user-me";
const me = { displayName: "me", isMe: true };
const jane = { displayName: "jane", isMe: false };
const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();

describe("documentKey", () => {
  test("takes the ID from a document URL or accepts it bare", () => {
    expect(documentKey(`${DOC_URL}?tab=x#comment-1`)).toBe("d0e53c4266e0");
    expect(documentKey("D0E53C4266E0")).toBe("d0e53c4266e0");
    expect(documentKey("https://linear.app/acme/issue/CCA-1/x")).toBeNull();
    expect(documentKey("no")).toBeNull();
  });
});

describe("parseDocumentActivity", () => {
  test("keeps others' comments, replies, resolutions, and edits, newest first", () => {
    const document = {
      url: DOC_URL,
      comments: {
        nodes: [
          { id: "c1", createdAt: at(T0 + 1), url: `${DOC_URL}#comment-c1`, user: jane, parent: null, resolvedAt: at(T0 + 6), resolvingUser: jane },
          { id: "c2", createdAt: at(T0 + 2), url: `${DOC_URL}#comment-c2`, user: me, parent: { id: "c1" }, resolvedAt: null },
          { id: "c3", createdAt: at(T0 + 3), url: `${DOC_URL}#comment-c3`, user: jane, parent: { id: "c1" }, resolvedAt: null },
          { id: "c4", createdAt: at(T0 + 4), url: `${DOC_URL}#comment-c4`, user: me, parent: null, resolvedAt: at(T0 + 7), resolvingUser: me },
        ],
      },
    };
    const edits = [
      { id: "e1", createdAt: at(T0 + 5), actorIds: [ME, "user-jane", "user-gone"] },
    ];
    const names = new Map([["user-jane", "jane"]]);
    expect(parseDocumentActivity(document, edits, ME, names)).toEqual([
      { id: "resolved:c1", kind: "resolved", createdAt: at(T0 + 6), actor: "jane", url: `${DOC_URL}#comment-c1` },
      { id: "edit:e1", kind: "edit", createdAt: at(T0 + 5), actor: "jane, Someone", url: DOC_URL },
      { id: "comment:c3", kind: "comment", createdAt: at(T0 + 3), actor: "jane", url: `${DOC_URL}#comment-c3`, reply: true },
      { id: "comment:c1", kind: "comment", createdAt: at(T0 + 1), actor: "jane", url: `${DOC_URL}#comment-c1`, reply: false },
    ]);
  });
});

/** A fake Linear API with one document whose activity a test can change. */
function fakeLinear() {
  const api = {
    comments: [] as any[],
    history: [] as any[],
    requests: [] as string[],
    gone: false,
  };
  const fetcher: Fetcher = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body as string);
    const name = query.match(/query (\w+)/)?.[1] ?? "anonymous";
    api.requests.push(name);
    const notFound = (path: string) => Response.json({ data: null, errors: [{ message: "Entity not found", path: [path], extensions: { code: "INPUT_ERROR" } }] });
    switch (name) {
      case "LinearNotificationsUnread":
        return Response.json({ data: { inboxNotifications: { nodes: [], pageInfo: { hasNextPage: false } }, organization: { urlKey: "acme" } } });
      case "LinearFindDocument":
        return variables.id === DOC.slugId && !api.gone ? Response.json({ data: { document: DOC } }) : notFound("document");
      case "LinearUserNames":
        return Response.json({ data: { users: { nodes: variables.ids.filter((id: string) => id === "user-jane").map((id: string) => ({ id, displayName: "jane" })) } } });
      case "LinearTicketActivity": {
        if (api.gone && variables.d0) return notFound("d0");
        const data: Record<string, unknown> = { viewer: { id: ME } };
        if (variables.d0) {
          data.d0 = { id: DOC.id, url: DOC_URL, comments: { nodes: api.comments } };
          data.h0 = { history: api.history };
        }
        return Response.json({ data });
      }
    }
    throw new Error(`unexpected query ${name}`);
  };
  return { api, fetcher };
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map((part) => part.text).join("");

describe("fetchActivity for documents", () => {
  test("names editors in a second request and reports a vanished document as missing", async () => {
    const { api, fetcher } = fakeLinear();
    api.history = [
      { id: "e2", createdAt: at(T0 - 1_000), actorIds: ["user-jane"] },
      { id: "e1", createdAt: at(T0 - 2_000), actorIds: [ME] },
      { id: "e0", createdAt: at(T0 - 7 * 24 * 3_600_000), actorIds: ["user-jane"] },
    ];
    const result = await fetchActivity("k", fetcher, { issues: [], documents: [{ id: DOC.id, contentId: "content-1" }] }, undefined, T0);
    expect(result).toEqual({
      kind: "ok",
      missing: [],
      activity: { [DOC.id]: [{ id: "edit:e2", kind: "edit", createdAt: at(T0 - 1_000), actor: "jane", url: DOC_URL }] },
    });
    expect(api.requests).toEqual(["LinearTicketActivity", "LinearUserNames"]);

    api.gone = true;
    expect(await fetchActivity("k", fetcher, { issues: [], documents: [{ id: DOC.id, contentId: "content-1" }] }, undefined, T0)).toEqual({
      kind: "ok",
      activity: {},
      missing: [DOC.id],
    });
  });
});

describe("document subscriptions", () => {
  test("watching a document by URL starts a turn for others' activity and stays out of the footer", async () => {
    const { api, fetcher } = fakeLinear();
    let clock = T0;
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => clock, watchMs: 3_600_000 }), {
      pluginId: "linear-notifications",
      session: { id: "session_a", name: null },
    });
    await expect(kit.callTool("watch", {})).rejects.toThrow("Give at least one ticket or document");
    expect(text(await kit.callTool("watch", { documents: [`${DOC_URL}#comment-x`, "ffffffffffff"] }))).toBe(
      `Watching: Document "Launch plan" (${DOC_URL}).\nNot found, or not visible to the API key: ffffffffffff.`,
    );
    expect(kit.footer.has("ticket")).toBe(false);

    clock += 60_000;
    api.comments = [{ id: "c1", createdAt: at(clock - 3_000), url: `${DOC_URL}#comment-c1`, user: jane, parent: null, resolvedAt: null }];
    api.history = [{ id: "e1", createdAt: at(clock - 2_000), actorIds: ["user-jane"] }];
    await kit.runCommand("refresh");
    expect(kit.messages.map((message) => message.text)).toEqual([
      [
        "New activity from others on Linear tickets and documents this session watches:",
        "",
        `Document "Launch plan" (${DOC_URL}):`,
        `- jane commented: ${DOC_URL}#comment-c1`,
        "- jane edited the document",
        "",
        "Fetch the details you need, such as a comment's text or a document's changes, with the Linear tools, and decide whether it changes the work.",
      ].join("\n"),
    ]);

    expect(text(await kit.callTool("unwatch", { documents: ["d0e53c4266e0"] }))).toBe('Stopped watching: document "Launch plan".\nWatching: none.');
    await kit.shutdown();
  });

  test("tickets and documents share one limit", async () => {
    const { fetcher } = fakeLinear();
    const kit = await startTestPlugin(createPlugin({ stateDir: dir, apiKey: "k", fetcher, now: () => T0, watchMs: 3_600_000 }), {
      session: { id: "session_a", name: null },
    });
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      join(dir, "sessions", "session_a.json"),
      JSON.stringify({
        version: 2,
        tickets: Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, identifier: `X-${i}`, url: DOC_URL, cursor: "" })),
        delivered: [],
      }),
    );
    await expect(kit.callTool("watch", { documents: [DOC.slugId] })).rejects.toThrow("at most 10 tickets and documents together");
    await kit.shutdown();
  });
});
