# Linear notifications

Shows how many unread notifications your Linear inbox has, as a footer item
(`Linear 34`), and tells a session about new activity on the ticket it's
working on (below). The item is hidden when there are none. Built on Kit plugin
protocol v2 with the helper from Kit v0.68.0.

- Reads `LINEAR_API_KEY` (a Linear personal API key) from the Kit server's
  environment. It sends one read-only GraphQL query that asks for unread
  notification IDs in the visible inbox (`inboxNotifications`, which leaves out
  archived and snoozed items) and the workspace's URL key. It never reads titles
  or bodies, and it changes nothing in Linear.
- Checks every 5 minutes. Every session's instance shares `.state/state.json`
  and a fetch lease, so Linear gets about one request per interval however many
  sessions are open. Failures back off from 1 to 30 minutes. It waits for
  `Retry-After` when rate limited, and retries hourly after the key is rejected.
- Commands: `linear-notifications.open` opens `https://linear.app/<workspace>/inbox`
  (in the Mac app's browser; the terminal UI ignores plugin URL requests), and
  `linear-notifications.refresh` checks right away (at most once every 30 s).

| Footer | Meaning |
| --- | --- |
| `Linear 3` | 3 unread, checked within the last 10 minutes |
| *(hidden)* | 0 unread, checked within the last 10 minutes |
| `Linear 50+` | more than 50 unread |
| `Linear 3~` | last good count is older than 10 minutes |
| `Linear …` | not checked yet |
| `Linear !` | the check is failing and there is no recent count |
| `Linear no key` / `Linear bad key` | `LINEAR_API_KEY` is missing / rejected |

## Ticket activity

A session subscribes to tickets explicitly with two model tools:

- `linear-notifications__watch` takes `tickets`, one to 10 identifiers such as
  `CCA-2527`, and looks each one up. It reports what the session watches and any
  identifier Linear doesn't know or the key can't see.
- `linear-notifications__unwatch` takes `tickets`, or nothing to unsubscribe
  from all of them.

The tools add a line to the system prompt asking the agent to watch the ticket
it starts working on and to unwatch it when the work is done. A session
watches at most 10 tickets. Subscriptions belong to the session and survive
reloads. While a session watches tickets, a second footer item shows them:
`CCA-2527`, or `CCA-2527 +2` for several.

Every 2 minutes the plugin checks watched tickets for:

- comments by anyone else, bots and integrations included;
- status changes by anyone else, or by an integration or automation;
- assignee changes by anyone else.

Nothing done with your own Linear account counts, including comments or
changes an agent makes through the Linear MCP with your credentials. That
keeps a session from waking itself up. As a consequence, a status change
Linear records as yours (even one a GitHub integration made for you) is
skipped too.

New activity starts a turn in the session with a plugin message. It says who
did what, grouped by ticket, with links. It never includes comment text; the
agent fetches that itself if it needs it. Activity from before a subscription
isn't reported. While a turn is running, the footer shows `CCA-2527 2 new`,
and the plugin delivers the activity once the turn ends. Each item is
delivered to a session once, even across reloads. One request covers every
session's tickets (at most 25). A ticket that Linear stops returning, because
it was deleted or the key lost access to it, is left out so it can't block the
others.

Shared state lives in `.state/`:

- `tickets.json`: recent activity (who, when, links, status and assignee names);
- `watch/`: the tickets each loaded session watches;
- `sessions/`: each session's subscriptions and what it has been told. A
  session's record is removed once the session hasn't been loaded or changed
  for 30 days.

Tests: `bun test`.
