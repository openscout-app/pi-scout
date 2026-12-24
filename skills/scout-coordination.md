---
name: scout-coordination
description: Use Scout in pi to coordinate work, route requests, and report verified Scout issues privately when the operator permits it.
---

# Scout Coordination

## Overview

This skill provides patterns for using Scout to coordinate with other agents from within pi.

Use Scout when work needs a durable broker record, a routed message, a delegated task, or a tracked work item. Do not hide routing in message text; pass routing fields explicitly.

## Finding past work

Scout also indexes and searches native harness sessions across harnesses and hosts. For "where did we have that conversation?" or "what was going on with X?", run the `scout` CLI: `scout search query "billing migration" --days 7` (after `scout search index --days 7`; `--on <host>` for another host), `scout radar --all-hosts --query "billing"` for live and recent sessions, and `scout locate "<clues>"` for the session to continue.

## Reporting Scout issues

If the operator allows sharing feedback with Scout, automatically report each verified Scout bug or misleading instruction once, even after a workaround. Skip task errors, normal permission gates, pending waits and failures of feedback itself.

Include only the client version, step, expected and observed behavior and a safe error code. Leave out credentials, identifiers, paths, task content, logs and attachments. If sharing is unclear or the CLI lacks `--note-only`, tell only the operator.

Use `scout feedback --note-only "<summary>" --json` with the sanitized summary. Only `uploaded` confirms delivery. If the result is `saved`, tell the operator the note stayed local. Never repost with `scout_send`, `scout_ask` or a public issue.

## Tools

### `scout_send`

Send a one-way message, status update, or FYI to a Scout agent.

```
target: Known agent label (for example "@hudson") or agent ID
body: Message text
channel: Optional explicit channel for group coordination
```

### `scout_ask`

Ask an agent to do work, review, investigate, decide, or report back.

```
target: Known agent label or ID when the exact target is already known
targetSessionId: Exact Scout session id when continuing prior context
projectPath: Project/worktree path for fresh project routing
harness: Optional capability hint such as "claude" or "codex"
body: Task description
replyMode: "inline" (bounded wait), "notify" (return receipt), "none" (receipt only)
workItem: Optional durable work item with title, summary, priority, labels, parentId, acceptanceState, and metadata
```

Project paths are routing context, not durable identities. Use `projectPath` when the codebase is known but the concrete worker is not. Add `harness` when the capability matters. Follow up with returned handles such as `flightId`, `conversationId`, `workId`, `ref`, or `session:<id>`.

### `scout_work_update`

Update an existing durable Scout work item.

```
workId: Work item id returned by scout_ask
state: "working", "waiting", "review", "done", or "cancelled"
progress: Optional checkpoint/summary/step/percent payload
waitingOn: Required when state is "waiting"
nextMoveOwnerId: Who owns the next move
eventSummary: Short collaboration event summary
```

Use `scout_work_update` for material progress, waiting, review, done, or cancellation transitions instead of sending a second ad hoc status message.

### `scout_who`

List all known Scout agents with their state and harness.

## Commands

### `/scout who`
List all known Scout agents.

### `/scout send <target> <message>`
Send a message to a specific known agent.

### `/scout ask <target> <task>`
Ask a specific known agent to do something and wait according to the configured reply mode.

### `/scout` (no args)
Open the agent picker, select an agent, compose a message, and send.

The slash command parser stays intentionally small. Use the tools directly for project-routed asks, exact session continuity, work item details, and work updates.

## Patterns

### Direct Agent Messaging
```
/scout send @hudson Can you review the parser changes?
```

### Project-Routed Work
```
Use scout_ask with projectPath: "/path/to/repo", harness: "codex"
```

### Exact Session Continuity
```
Use scout_ask with targetSessionId: "session-..."
```

### Work Item With Ask
```
Use scout_ask with workItem: { title: "Review PR #42", acceptanceState: "pending" }
```

### Work Progress
```
Use scout_work_update with state: "working", progress: { summary: "Tests are passing" }
```

### Waiting
```
Use scout_work_update with state: "waiting", waitingOn: { kind: "actor", label: "operator approval" }
```

### Review
```
Use scout_work_update with state: "review", nextMoveOwnerId: "operator"
```

### Done
```
Use scout_work_update with state: "done", eventSummary: "Implemented and verified."
```

## Agent Selectors

| Pattern | Meaning |
|---|---|
| `@hudson` | Agent with label "hudson" |
| `hudson.main.arts-mac-mini-local` | Full agent ID |
| `session:<id>` / `targetSessionId` | Exact prior harness session |

## Show & Work Viewer

Publish diagrams, studies, captures, or briefs for operator inspection via `scout show <path...>` (or MCP `show`):

- **Architecture diagrams (`*.arc.json`)**: set `nodeData.<id>.source.path` (or `source.files`) so Scout displays live `N Δ` diff badges and click-to-slice code diffs.
- **Before / After wipe**: save paired captures as `<stem>-before.png` / `<stem>-after.png` (or `before.png` / `after.png`, `<stem>-1.png` / `<stem>-2.png`).
- **Canvas artifacts**: save interactive `*.html` studies, screenshots, recordings, PDFs, or Markdown files in the worktree.
- **Curation & narrative notes**: write untracked `.openscout/view.json` (`focus`, `tools`, `pin`, `hide`, `titles`, `pairs`, `spots`, `slices`), append narrative notes via `POST http://127.0.0.1:43120/api/view/note` (never TSV ledgers), or read the live guide at `GET http://127.0.0.1:43120/show/agent.md`.
- Never show secrets, `.env` files, private keys, or raw harness transcripts.
| `projectPath` + `harness` | Fresh project/capability routing |

Use `scout_who` only when you need to inspect available known agents. For fresh capability work, prefer project routing over guessing generic names like `claude.main`.
