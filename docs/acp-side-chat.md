# Standalone ACP side-chat

A local operator registers adapters through `DESIGN_ACP_RUNTIMES_JSON` (a JSON array) or the `acp.runtimes` option on `createService`. Opening a project and listing runtimes leave adapters stopped.

| Registry field | Meaning |
| --- | --- |
| `runtimeId`, `label` | Portable identity and display name |
| `command` | Operator-installed executable, mounted read-only as `/runtime/adapter` |
| `args` | Optional fixed argument array. File arguments refer to sandbox locations. |
| `files` | Optional array of individual `{ source, target }` read-only files. Include the dynamic loader, required shared libraries and adapter modules for dynamically linked runtimes. |
| `settings` | Optional explicit `LANG`, `LC_ALL` and `TZ` values |
| `imageContent`, `loadSession` | Operator-enabled features. Each connection also requires support in the ACP initialize response. |
| `mcpNode` | Optional operator-installed Node executable for the bundled MCP stdio relay. Include its shared libraries in `files`. |

Configure source files with their resolved absolute filenames. This prevents symlink chains in a working copy from selecting adapter code or dependencies.

The production launcher requires Linux bubblewrap with working user, mount, PID, IPC, UTS and network namespaces. Discovery reports unavailable runtimes when the sandbox probe fails. The sandbox has a private writable `/scratch` tmpfs and an isolated network. Use an adapter that can operate with its installed local dependencies. Terminal capability is disabled.

## Human control API

`GET /api/acp/runtimes` returns the runtime info array in the standard `{ ok, data }` envelope. All session calls use authenticated JSON `POST /api/acp/projects/{workingCopyId}/{operation}` on the local control origin. Sessions reference an existing active Track A1 draft.

| Operation | Body | Result in `data` |
| --- | --- | --- |
| `create` | `{ runtimeId, draftId }` | Connected `AcpSession` |
| `get`, `resume`, `disconnect` | `{ sessionId }` | `AcpSession` |
| `prompt` | `AcpPromptInput` | `{ turnId }` |
| `events` | `{ sessionId, lastEventId? }` | `{ events: [{ id, update }], lastEventId, earliestCursor, cursorExpired?, recovery? }` |
| `permission` | `{ sessionId, requestId, decision }` | Empty object |
| `cancel` | `{ sessionId, turnId }` | Disconnected `AcpSession` |

Poll from cursor zero, then pass back the last returned event ID. Each page includes up to 128 events. Event IDs increase for the lifetime of the session. The broker keeps the newest 1,024 events within a 1 MiB serialized JSON limit. The transcript retains up to 256 messages within its own 1 MiB limit. Both limits use UTF-8 bytes.

`earliestCursor` is the last evicted event ID, initially zero. An older cursor returns an empty page with `cursorExpired: true`. When retention cuts through a message, polling at or before that boundary returns a `recovery` snapshot. Restore the transcript and tasks from `recovery.session` and any unanswered requests from `recovery.pendingPermissions`. Seed the in-progress assistant message from `recovery.partialMessage` when present, then poll from the returned `lastEventId`. The snapshot and cursor describe the same instant. For an expired page without a snapshot, refresh the session and poll from the returned `lastEventId` to replay the retained events. A cursor ahead of the newest ID is invalid.

An active turn has a five-minute overall deadline, including time spent awaiting permission. An idle adapter expires fifteen minutes after connection or turn completion. Polling leaves these deadlines in place. Operators can set positive integer `acp.turnTimeoutMs` and `acp.idleTimeoutMs` values on `createService`. On expiry the broker revokes access and reaps the process tree. The disconnected session reports `timeoutReason` (`turn_timeout` or `idle_timeout`), and a timed-out turn ends with a `turn_failed` event carrying code `turn_timeout`.

Permission decisions are `allow_once` and `deny`. Cancellation ends the process tree. Resume explicitly to continue from the saved conversation. Adapters with session loading can replay their own context. A fresh adapter receives saved conversation text with its first prompt.

Use `fix_comments` with `context.commentThreadIds` and `generate_variants` with `context.pageId` and a count of two or three. Variant generation defaults to two. Supply image references in `context.attachmentIds`.

Adapters read and write virtual `/draft` paths through ACP filesystem calls. Variant prompts include each candidate's workspace prefix and entry path. The optional MCP server exposes `design_read_draft_file` and `design_write_draft_file` using the same capability and writer gate. Session records, transcripts and cursor history are private service state.

The editor asks for the candidate’s status with a fresh request ID each time the iframe loads or the SDK announces a document. Starting a new document navigation in the editor or inside the preview revokes the previous result. The SDK can confirm readiness once the document and its deferred scripts finish loading. A failure to load or execute a script disables selection until a healthy document loads.

Set `ACP_REQUIRE_LINUX_SANDBOX=1` when running `tests/acp/linux.test.ts` to require a successful real namespace test.
