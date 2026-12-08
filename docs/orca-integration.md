# Orca integration

The delivery picker can also show T3 Code when its CLI is available on the Helpra host. Orca stays the default for a matching active agent until you choose a destination. The existing local CLI, remote bridge, signed webhook, and Embed Bridge each keep their own delivery channel and protocol. [T3 Code setup](t3-code-integration.md)

## Local Orca browser

1. Start the editor with `npx @helpra/design`.
2. Open its printed control URL in Orca's built-in browser. Keep an open agent in that Orca workspace.
3. On Home, look for the green dot next to **MCP settings**. Click it to see the available IDEs and choose the default IDE for the current browser tab.
4. **Send** is the default for a new comment when an agent is ready. Choose a mode in **Delivery options**, then press Enter or click the primary button. **Add to pool** collects comments until you click the paper plane in the header. **Save** keeps the comment in the discussion.
5. Typing a reply or attaching an image in an open discussion reveals **Save** and the delivery controls. **Save** keeps the reply in the discussion. **Add to pool** queues that reply by default, and **Send now** delivers it immediately. Enter follows the active delivery action. The header count covers queued comments and replies. Each reply shows its own delivery status, and removing it from the pool leaves it in the discussion. Use **Retry** after a confirmed delivery failure.
6. Pencil sketches use **Send**, **Add to pool**, and **Save**.

Each editor tab starts in **Current** mode. The local editor in Orca adds a per-document URL marker. Helpra Design matches it to one loaded page for the same working copy using read-only Orca tab metadata. Copied links from the editor omit the marker. **Current** follows the verified agent in that page's workspace, using an active pane reported by Orca or the workspace's sole verified recipient. Choose a chat explicitly when Orca reports several live panes without a confirmed focus or its chat roster is incomplete. If Orca cannot confirm a modern embedded page temporarily, the editor waits for it to reconnect. Choose a specific terminal or chat to pin it for that tab. Choose **Current** to resume following Orca. The choice survives reloads of the verified Orca page. In a regular browser, same-origin navigation and reload preserve the choice when the tab confirms its browsing context and reclaims its Web Lock. New tabs start in **Current**, including tabs opened with a copy of another tab's session storage. Preferences expire after 30 days of inactivity, including when the service was offline. Open the editor with a working copy to use automatic delivery. At send time, the service resolves **Current** again and verifies the recipient before submitting the handoff. **Send** reports mailbox acceptance. **Queue** is available for a busy T3 Code thread. MCP settings configures the separate MCP connection.

When Orca has a loaded editor for the working copy, the picker also offers live top-level panes in local bot homes whose chats are still active. These chats need an explicit choice unless Orca verifies them in the editor's own workspace. Tabs verified by Orca page ID each use the working copy in their own URL, even when the workspace has other editor tabs. Requests without a verified page still need an unambiguous working copy for that workspace, including suspended tabs. Use search in the header or comment delivery picker to find a bot or chat title. Before sending, the editor refreshes the selected recipient's workspace and verifies that its chat or terminal is still open. If the automatic recipient has become ambiguous, choose the intended recipient before sending.

The CLI comes from `ORCA_CLI_COMMAND` when set. Otherwise the editor looks for `orca.exe` on Windows, `orca` on macOS, or `orca-ide` on Linux. On Linux it also checks the Orca AppImage shim under `XDG_CONFIG_HOME` (default `~/.config`) and `~/.local/bin/orca-ide`. Set the override to the executable path for other installations outside `PATH`. Linux GNOME Orca paths are rejected.

To use the local editor from a regular Chromium window, run `helpra-design bridge` for the same local instance. Keep a matching editor tab and live agent in Orca while the bridge runs. In regular Chromium, **Current** follows Orca's focused workspace for that working copy.

For an `--external` instance, sign in with `helpra-design login <URL>` and run `helpra-design bridge --origin <URL>` on the workstation with Orca. Open that control URL in the Orca worktree. [Personal bridge setup and commands](external.md#connect-orca-or-t3-code)

## Optional self-hosting

Configure the process environment with the following values. Generate a different 32-byte random value for each credential with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`.

| Variable | Value |
| --- | --- |
| `DESIGN_CONTROL_ORIGIN` | Exact HTTPS origin for the editor, such as `https://design.example.org` |
| `DESIGN_PREVIEW_ORIGIN` | Exact HTTPS origin on a separate hostname, such as `https://preview.design.example.org` |
| `DESIGN_HUMAN_TOKEN` | Owner key entered in the browser |
| `DESIGN_AGENT_TOKEN` | Agent credential sent as `Authorization: Bearer …` |
| `HELPRA_DESIGN_HOME` | Optional dedicated directory for the server workspace |

Start with `npx @helpra/design --mode remote`. Proxy the control and preview hostnames to ports 4310 and 4311 respectively. Preserve each original Host header and allow SSE streaming. The process binds to loopback by default. In an isolated container network, set `DESIGN_BIND_HOST=0.0.0.0`.

For Docker Compose, configure `DESIGN_HOST` and `DESIGN_PREVIEW_HOST` as hostnames without the scheme and set both credentials. From a checkout run `docker compose -f deploy/compose.oss.yaml up --build`. Caddy handles TLS for those hostnames. The editor workspace is stored in the `workspace` volume.

The browser uses a protected `__Host-hd_session` cookie. Agents connect to Streamable HTTP at the control origin's `/mcp`. Use the Bearer header on every request and keep it out of URLs. Use `--stateless-mcp` for stateless proxies. From **MCP settings**, the owner can issue an additional agent key. The editor shows it once and stores only its hash. Rotating the owner key invalidates the keys issued under it. OAuth is outside v1. The private HTTP switch `--allow-private-http-origins` is for explicitly trusted networks. Secure browser sessions require HTTPS in production.

### Forward to a local Orca workspace

Open the remote editor URL in Orca's built-in browser with an active agent. On the same computer, put the server's agent credential in `DESIGN_AGENT_TOKEN`, then run:

```sh
npx @helpra/design orca-bridge --origin https://design.example.org
```

The bridge advertises an available target while its active browser tab and agent match. It listens for comment events over SSE, checks the current recipient again, and acknowledges delivery to the server. Select the bridge in the editor if multiple channels are available.

The Orca message includes the comment, project context, and a link to the thread. When image bytes are available to the local sender, it saves temporary copies in its private state directory and includes their file paths. A confirmed refusal removes the copies for that attempt. Copies older than 24 hours are removed on the next send, and the original images remain available in the discussion. Images above the bridge transfer limit are listed by their MCP resource URI. Orca delivery represents acceptance by the destination mailbox. An unconfirmed send is displayed separately to avoid waking the agent twice.

### Use a webhook

Set `DESIGN_AGENT_WEBHOOK_URL` to the receiver's HTTPS endpoint and `DESIGN_AGENT_WEBHOOK_SECRET` to a shared signing key of at least 32 characters. Select **Webhook** as the delivery channel when composing or replying to a comment. The Home indicator shows open IDE agents.

The request body is an `AgentCommentDispatchPayload` JSON object. Verify `X-Helpra-Dispatch-Signature` using HMAC-SHA256 over the string `X-Helpra-Dispatch-Timestamp + "." + rawBody` and compare digests in constant time. The header is `sha256=<hex digest>`. Reject stale timestamps. Use `Idempotency-Key` as the stable deduplication key, persist it before acknowledging, and return 2xx on a duplicate already accepted. The optional `X-Helpra-Message-Id` response header appears in the delivery receipt.

## Electron host SDK

`@helpra/design/embed` ships JavaScript and TypeScript declarations and has no runtime dependencies. It supports Orca and a desktop host as host types.

For a `WebContentsView`, expose a `HelpraDesignHostBridge` with Electron's `contextBridge.exposeInMainWorld("helpraDesignHost", bridge)`. Keep `contextIsolation` enabled and Node integration disabled. Bind the preload and IPC handlers to the expected editor origin.

For an iframe, start the local editor with `DESIGN_EMBED_PARENT_ORIGIN` set to the parent's exact HTTP(S) origin. Call `exposeDesignHost(bridge, iframe.contentWindow, editorOrigin)` from the parent. Keep the cleanup function and call it on unmount. The editor's `connectDesignHost` checks the source window and exact origin for calls, replies, and context changes. The parent origin is configured at startup.

| Direction | API |
| --- | --- |
| Host to Design | `getContext()` supplies the theme, locale, active agent, capabilities, and optional initial view and target |
| Host to Design | `onContextChanged(listener)` subscribes to live context updates |
| Design to host | `sendToAgent(payload)` returns delivery status and an optional message ID |
| Design to host | `titleChanged(state)` and `selectionChanged(state)` synchronize tab chrome |
| Design to host | `openExternal(url)`, `contextMenu(event)`, and `setFullscreen(enabled)` delegate host actions |

In a batch, `commentPool.artboards` contains one entry per artboard. Each thread entry carries its anchor and link. The entry's `messageId`, `text` and `attachments` describe the root comment when it was selected for delivery. Selected replies appear in `replies` with their own message IDs, text and attachments.

Validate command arguments again in privileged Electron handlers. Accept external links only for permitted schemes. Bind `sendToAgent` to open agents and deduplicate by `dispatchId`. The artboard preview is on a separate origin and does not participate in the host bridge.
