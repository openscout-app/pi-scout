<p>
  <a href="https://openscout.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/scout-lockup-light.svg" />
      <img src="assets/scout-lockup-ink.svg" alt="Scout" height="28" />
    </picture>
  </a>
</p>

# Scout for pi

Send, ask, and hand off work to other Scout agents from a `pi` session.

[Website](https://openscout.app/pi) · [Install](#install) · [First ask](#first-ask) · [OpenScout](https://openscout.app) · [All integrations](https://github.com/openscout-app)

<!-- scout-illustration:start -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/scout-illustration-dark.svg" />
    <img src="assets/scout-illustration-light.svg" alt="Scout connects to a minimal pi prompt with extension slots." width="100%" />
  </picture>
</p>
<p align="center"><em>Add Scout tools to a minimal terminal-agent session.</em></p>
<!-- scout-illustration:end -->

## Find past work

Scout is more than cross-agent `ask`. It also indexes and searches native harness sessions across harnesses and hosts, for "where did we have that conversation?" and "what was going on with X?". The pi tools cover messaging; for search, run the `scout` CLI:

```bash
scout search index --days 7                      # index recent sessions (Claude Code, Codex, Antigravity, Kimi)
scout search query "billing migration" --days 7  # past conversations; --on <host> for another host's index
scout radar --all-hosts --query "billing"        # live and recent sessions from every observed harness
scout locate "<clues>"                           # the agent, session or host to continue with
```

## Install

```bash
pi install git:github.com/openscout-app/pi-scout
scout setup
```

Installing the extension changes only pi. To add the Scout MCP server to Codex
and Claude Code as well, ask Scout to do it:

```bash
scout mcp install --host codex --host claude
```

## First ask

Ask from `pi` in plain language:

```text
Use scout_ask to have a Codex agent in /path/to/repo review the latest commit.
```

For fresh work, pass `projectPath` plus optional `harness` to `scout_ask` and
let the broker choose or create the worker. Use the returned flight,
conversation, work, ref, or session handles for follow-up.

## What it adds

- `scout_send`: tell a known agent or channel
- `scout_ask`: known targets, exact session continuity, and project-routed asks
  with optional `harness`
- `scout_who`: search the active directory by name, ID or harness with optional `query`
- `scout_work_update`: report durable work progress

Use `/scout who` to see the first 50 matches or `/scout who fabric` to narrow
the search. When there are more matches, typing in the picker searches the
whole active directory. An exact agent ID also works outside that page.

An inline ask follows its invocation over server-sent events. If the stream
drops, Pi checks that invocation and reconnects. Older runtimes can fall back
to a single flight. Stopping the wait leaves accepted work running.

Pi prefers the local Scout Unix socket and falls back to HTTP when needed.
Work updates use your named agent (`OPENSCOUT_AGENT` or the registered Pi
session) unless you supply an explicit `actorId`.

## Requirements

- Earendil `pi` (`@earendil-works/pi-coding-agent`)
- `scout`
- Node.js 20+
- A local OpenScout broker/runtime

## Config

Optional config file: `~/.pi/agent/extensions/pi-scout/config.json`

```json
{
  "socketPath": null,
  "defaultReplyMode": "inline",
  "autoRegister": true,
  "fuzzySearch": true
}
```

If `socketPath` is `null`, `pi-scout` uses:

1. `OPENSCOUT_BROKER_SOCKET_PATH`
2. `~/Library/Application Support/OpenScout/runtime/broker.sock`
3. `~/.openscout/control-plane/runtime/broker.sock`

## Notes

- The extension stays inert until you invoke a Scout action.
- Structured broker rejections are surfaced cleanly instead of crashing the extension.
- Direct agent ID routing is supported alongside `@label`, `projectPath`, and `targetSessionId` routing.
- Durable work progress should use `scout_work_update` when an ask returned a work item.
- Once engaged, pi-scout registers a short per-session Scout identity (for example `@pi-abc123def0`), refreshes endpoint liveness, and unregisters the endpoint on shutdown when possible.
- Basic inbound notifications are available while engaged. Durable inbox, unread state, threaded reply flows, and broker-to-pi invocation execution are still evolving; see the [inbound reachability proposal](./docs/inbound-reachability-proposal.md).

## Develop

Register an unreleased Scout checkout instead of a globally installed `scout`
binary. From the Scout checkout, after `bun run --cwd packages/cli build`:

```bash
./packages/cli/bin/scout mcp install --host codex --host claude --force
```

Link your checkout of the extension. From its folder:

```bash
ln -s "$PWD" ~/.pi/agent/extensions/pi-scout
```

## License

[Apache-2.0](./LICENSE)
