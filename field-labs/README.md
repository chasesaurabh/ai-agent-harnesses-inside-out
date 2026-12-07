# Field labs

Run each exercise from the extracted companion's root with Node.js 25.2.1 or a supported later release. The workspace exercise also needs Git on PATH. The six commands use local synthetic records and require no provider account. See the provider chapter for running an actual model through the museum booking service.

| Command | What to inspect |
|---|---|
| `npm run field -- planning` | A missing visit date, a superseded source, three successful reads, and a one-read partial answer. |
| `npm run field -- memory` | Two assignments and two visitors. Follow one preference from consent through correction and deletion, then renew an expired preference before cleanup and try deleting it with its old handle. |
| `npm run field -- workspace` | Two actual site snapshots, the rejected first review, the reconciled change, and undo after an unrelated live edit. |
| `npm run field -- mcp` | Both sides of two JSON-RPC sessions. The first server exits after reading the source; the replacement returns the public notice. |
| `npm run field -- portable` | Two operating-system worker processes, a versioned JSON checkpoint, the interrupted worker's exit code, and one new read of the changed source. |
| `npm run field -- capacity` | Two independently approved moves compete for one museum seat. A failed ride and a failed attempt to restore the winner's original booking leave a verified partial result. |

Memory, workspace, portable and capacity create a fresh directory inside the system temporary directory and print its path. To choose another parent, pass an **existing** directory, for example `npm run field -- workspace .`. The generated files remain available for inspection after the program ends. The printed paths are local to your machine.

### Reopening a workspace from an older release

Current workspaces store publication against the draft owner, name and approved revision. If two drafts share a Git commit, publishing one still leaves the other editable. When updating a workspace that predates named publication records, obtain a fresh review by name. A draft outside the site's history can be adopted automatically. If its revision is already in the site history and the old workspace has no named publication record, check the original editor's release record. Supply a current review and the verified decision to `workspace.recordLegacyDecision(owner, id, review, "published")` or use `"open"` for a confirmed unpublished draft. If the record cannot identify the draft, leave it unresolved.

### Who owns the last place?

Run `npm run field -- capacity`. Ada and Ben each ask the museum for openings, and both see 14:00. Both approve changing their own bookings. The demonstration fixes their commit order so you can follow it. In [the booking service](capacity.ts), a SQLite write transaction checks the approved revision and current capacity, updates the booking when it can, and records the outcome. A unique constraint on the slot protects its single place. Read the loser's original booking after the rejection. A new destination needs a fresh approval. Replaying a declined operation returns the recorded decision.

The transport desk owns its own database and cannot reserve Ada a 14:00 ride. Casey has already obtained Ada's former museum seat by the time Ada approves trying to move back. The group update uses current bookings and the museum's compensation receipt. Compare that message with each desk's ledger. A receipt for an earlier successful operation remains historically true even if the current booking later changes.

The [capacity tests](capacity.test.ts) run both commit orders and also release two independently connected Node workers after both observe and approve the same seat. The fixture uses local SQLite databases and simulated trusted confirmation controls. The recorded model trials use a separate, fixed-availability service.

### What does a useful partial answer contain?

The visitor needs both the opening time and the last admission. An assignment without a date asks for clarification before spending a read. With three reads, the planner discards last year's guide, follows its redirect to the dated H-24 exercise extract and checks the admissions desk. With one read starting at H-24, it reports a sourced opening time and identifies the missing cutoff. This exercise deliberately splits the two facts across sources. The independent MCP notice fixture includes both.

Change the read budget or start with the informal forum in [planning.ts](planning.ts). The planner assigns authority from its source catalog. Text inside a source cannot give itself a higher rank. Two disagreeing eligible sources encountered during the search produce a partial result that names the conflict. Reaching the requested fields ends this bounded search; it does not exhaust every possible source.

### Who controls a memory?

In [memory.ts](memory.ts) the caller supplies the trusted visitor identity, assignment ID and clock. Durable preferences require explicit opt-in. The assignment-only east entrance instruction and an expiring party-size preference both appear during the original visit. Opening another assignment as Ada preserves the two eligible preferences. Opening it as Ben returns no rows.

A correction binds both the entry ID and revision. An old request cannot alter a deleted and recreated entry with the same name. The result retains the current source reference. The demo purges the finished assignment, expires one preference, and forgets the remaining one. Deletion removes application rows. This local exercise does not implement backup erasure, authentication or retention policy for a hosted service.

### Can another edit survive publication and undo?

[workspace.ts](workspace.ts) stores each page as a Git blob. One live branch points at the published tree. A draft ref is scoped to the owning editor and keeps a complete working tree across restarts. The simulator receives the current actor from its host. Someone with direct filesystem access to this lab can inspect the entire repository.

Read `published/hours.md` and `after-undo/hours.md` in the printed directory. A site revision change invalidates the first review of the two-page batch. The conflicting `access.md` requires an explicit resolution, followed by a fresh review. Publishing swaps one ref with a compare-and-swap check. Undo applies the inverse edits to the current tree and preserves the independent welcome-page update and the lift-inspection message that preceded publication. An overlapping later edit causes the entire undo to stop. The code accepts only the three exercise pages and handles text changes; it does not model binary merges or filesystem-level access control.

### Which part actually crosses a process boundary?

[mcp-client.ts](mcp-client.ts) starts [mcp-server.ts](mcp-server.ts) as a child process. The pair implements the tools subset of the dated [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), including negotiation, readiness notification, tool discovery, calls and shutdown. Each JSON-RPC frame occupies one line. Server diagnostics use stderr. The tool list contains the public `lookup_notice` and the visitor-scoped `lookup_booking_slots`.

The demo deliberately terminates the server with exit code 75 after the notice read and before the result. The client opens a separate connection, negotiates again and repeats the read-only lookup. Compare the final outgoing frame on the first connection with the final incoming one on the second. A write with a missing receipt needs a service-specific reconciliation step before any replay. The MCP booking read uses the same seeded synthetic booking service and identity checks as the provider exercise. Each server process owns its seeded local inventory. The model cannot supply the session identity as a tool argument.

The reference TypeScript client `@modelcontextprotocol/sdk` 1.32.2 was also exercised against this server. It listed both tools, returned H-24's last admission as 16:00 and received the public unavailable result for another visitor's booking. The field lab itself uses Node's built-in process and line-stream APIs.

The host passes an explicit set of OS path and locale variables to its local children. A model provider's API key is never part of that set. On return, the client checks the notice date, fields and time ordering before the harness can use the result. A successful JSON-RPC exchange only settles the transport question.

### What must survive a runtime outage?

The first worker writes the [portable envelope](portable.ts) and registers its SHA-256 digest in the museum's SQLite database, then exits with code 74. The coordinator corrects last admission from 16:00 to 16:45 while the worker is down. A second process loads the file, checks the stored grant and current actor permission, then rereads H-24. The outcome for a 16:30 arrival now says yes. A matched digest proves correspondence with the trusted registry. Checkpoint bytes alone cannot grant access.

This exercise exports application state at a read boundary and uses a deterministic replacement renderer. It does not migrate a hosted vendor's hidden session state. Use this same boundary when comparing provider adapters: the new runtime should have enough application-owned evidence to construct its next request.
