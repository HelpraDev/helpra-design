# T3 Code integration

Helpra Design sends saved comments, replies, Pencil sketches, and approval notes to a selected T3 Code thread. The editor remembers the selection for this working copy and browser tab. Saving with **Send to agent** checked uses the selected thread even when the IDE focus changes.

## Set up the CLI

1. Enable the bundled **t3 command** under **Settings → About** in T3 Code. Start T3 Code with the account and runtime you want Helpra Design to use. [T3 Code installation instructions](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/install.md)
2. From the environment that starts Helpra Design, run `t3 --version`, `t3 thread list --help`, and `t3 thread send --help`. The connector probes the version, project-scoped list, metadata-only show, and queued send capabilities. The CLI commands and JSON shapes are based on the v0.1.13 release. [T3 Code CLI reference](https://github.com/pingdotgg/t3code/blob/v0.1.13/docs/user/cli.md)

| Service host | CLI executable |
| --- | --- |
| macOS and Linux | `t3` on the service's `PATH` or a full executable path in `T3_CLI_COMMAND` |
| Windows | `t3.exe` on the service's `PATH` or a full executable path in `T3_CLI_COMMAND` |
| Node-compatible distribution | Explicit full path to the CLI's `.js`, `.mjs`, or `.cjs` entry point in `T3_CLI_COMMAND` |

`T3_CLI_COMMAND` is a single executable name or path. Put spaces inside the environment value itself. If Windows only offers an npm command shim, point the connector at the native executable or the verified Node entry point.

The editor uses the default T3 runtime for the service account. Set `T3_BASE_DIR` to the absolute data directory of a different runtime on that host. Restart the control service after changing startup configuration and select the thread for that runtime.

## Choose a thread and send

1. Open a working copy. The picker initially lists threads from the T3 project that contains that working copy. For a standalone design catalog, use **Link using a thread ID** and paste an existing T3 thread ID to link the working copy to its T3 project.
2. Open the target picker beside the comment delivery button or in the reply settings. Choose **T3 Code** and then the thread. Threads with the same title show different IDs and an available branch. Choosing a destination updates the picker without sending a message.
3. In a new comment, choose **Queue** when the selected T3 thread is busy, then submit. T3 queues the message as a follow-up while the thread is busy. Use **Send now** for Pencil sketches and **Send to agent** for replies and approval notes. Approval delivery creates a discussion for the saved note and shows a link to it.

The Active IDE indicator on Home and Canvas lists available IDEs. Choose a default for the current tab. On Canvas, delivery uses an available target in that working copy. If the preferred IDE disappears, the editor uses another available IDE for new deliveries and restores the preference when the IDE returns.

You can save locally with the checkbox cleared. When only a specific thread was selected and it disappears, the editor asks you to choose a target for later messages. An eligible Orca destination remains the local default before an explicit selection.

## Read delivery status

| Status | Meaning |
| --- | --- |
| Preparing or sending | Helpra has recorded the attempt and is preparing the request or waiting for T3 |
| Accepted | T3 has accepted the message and returned its message and run IDs |
| Queued | T3 has accepted the follow-up into the thread's queue |
| Delivery failed | Preparation failed or the CLI could not start. Retry, when offered, uses the saved message and its original destination |
| Delivery could not be confirmed | The CLI may have sent the message. Check the selected thread in T3 before taking further action |

The CLI's send command accepts a message over standard input and does not expose an idempotency key. Helpra keeps its dispatch receipt across service restarts and disables Retry when T3 has confirmed the queue or when the result is unknown. Acceptance describes the message handoff. Follow execution and agent results inside T3.

## Images and private servers

The handoff includes the observed design revision, artboard and discussion IDs, the discussion link, and available files. On a shared filesystem, the connector makes private copies of the Pencil PNG and supported attached images. Cached copies expire after 24 hours and are cleaned on a later delivery. The original attachments remain in the discussion.

If the target's filesystem cannot be verified or inline image bytes exceed the transfer budget, the message includes available `helpra-design://resources/…` references. Give the T3 agent access to the same Helpra Design MCP service to read those resources. The editor reports missing files or MCP-only evidence. [Helpra Design agent setup](agent-workflow.md)

Local mode probes T3 by default. Set `DESIGN_T3_ENABLED=0` to disable it. In remote or publication mode, set `DESIGN_T3_ENABLED=1` when T3 runs on the control host. Privileged discovery and sending require the authenticated human editor session.

For an `--external` instance, sign in on the workstation with `helpra-design login <URL>`. Bind the working copy with `helpra-design bridge bind --origin <URL> --working-copy <ID> --root <DIR>`, then run `helpra-design bridge --origin <URL>` there. [Personal bridge setup and commands](external.md#connect-orca-or-t3-code)
