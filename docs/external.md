# External setup

Use Node.js 24 or newer and configure two distinct DNS names. The wizard suggests `preview.<control-host>` for previews. Point both names at the host that terminates HTTPS.

```sh
npx @helpra/design --external
```

Choose the TLS mode and enter the first Admin's name, email and password. The wizard asks for the password twice with terminal echo disabled. On the next start, open the control URL printed by the same command. The default state is `~/.helpra/design-external/state/external`. Use `--state-dir` to choose a private directory on local storage.

## HTTPS

- **ACME** uses Let's Encrypt and one certificate for both names. Both must be publicly reachable on HTTP port 80 for validation. Provide HTTPS port 443 or the shared port in the configured origins. The process needs permission to bind these ports and reach the certificate authority. The wizard asks for a contact email and acceptance of the CA's terms. The instance renews its certificate in place and keeps the installed certificate until it has validated and saved a replacement.
- **PEM** reads an existing certificate chain and matching key that cover both names. Use `--tls-cert-file` and `--tls-key-file`. Restart the process after replacing the PEM files.
- **Proxy** listens on two loopback HTTP ports, 4310 for control and 4311 for preview by default. Use `--proxy-control-port` and `--proxy-preview-port` when sharing the host with a local editor. Configure the TLS proxy to check that SNI matches the requested host, preserve the exact public `Host` including any non-default port, and route each name to its printed upstream.

Sign-in limits count failures per account and per known client network. In proxy mode, requests without a trusted client IP share a fallback budget of 30 failures in 15 minutes. Once it is spent, requests using that budget receive `429` with `Retry-After` before password verification. Successful sign-ins do not spend the budget. To give client networks independent budgets, configure the TLS proxy to overwrite `X-Real-IP` and start Helpra Design with `--proxy-client-ip x-real-ip`. The service accepts one valid non-loopback client IP from a loopback proxy. The default `--proxy-client-ip socket` always uses the fallback in proxy mode.

`GET /api/health` on the control origin reports `tls.certificateExpiresAt` and `tls.previewCertificateExpiresAt`. A proxy date can be `null` when the instance cannot verify the public certificate through DNS and TLS. In proxy mode, local health checks can send `GET` or `HEAD` directly to the control upstream on `127.0.0.1` without proxy headers. Public `HEAD` requests to health and application document routes return status and headers without a body.

## Unattended start

Pass `--public-origin`, optionally `--preview-origin`, and `--tls-mode acme|pem|proxy` with the mode's options. For ACME also pass `--acme-email` and `--accept-acme-terms`.

The first start can read `--bootstrap-admin-file` from a private, ordinary file owned by the operating-system user. Set mode 0600 on POSIX or restrict the DACL to that user on Windows. The JSON object has exactly three string fields, `name`, `email` and `password`. The password needs at least 12 characters and can use up to 1024 UTF-8 bytes. Once the first Admin is saved, startup skips the file. You can delete it and keep the same start command.

You can also run `helpra-design admin init --state-dir DIR` locally before starting the service. The command accepts `--bootstrap-admin-file` for unattended initialization. Both entry points use the same one-time database transaction. A repeat `admin init` returns `external_admin_exists`.

## Application updates

The standalone editor checks the stable `@helpra/design` release in the npm registry. In the default `self_update` mode the local owner, or a signed-in Admin on an external installation, can apply it from the notification. The updater installs the offered version in private service state and snapshots the external SQLite database after the current service drains. A failed start restores the snapshot before restarting the previous release. The requesting tab saves its canvas view and asks you to finish an open comment or drawing first.

For a managed deployment, set `HELPRA_DESIGN_UPDATE_MODE=kubernetes` in the service environment or pass `--update-mode=kubernetes` to `start` or `start --external`. The CLI option overrides the environment. The notification provides version information to signed-in Admins and directs them to the system administrator. Update the image through the deployment workflow. A Helpra Design module embedded in a native host leaves update notifications to the host.

## Back up and restore

Stop the external service and wait for it to exit. Back up the state directory, including the SQLite database and any sidecar files, `account-master.key`, workspace sources and history, and Git synchronization state. Preserve ownership and private permissions. Skip any Unix sockets left by the Git credential helper after an interrupted run. Keep externally supplied TLS files in a separate protected backup. The SQLite migration backups alone cover only the database.

Restore the directory to private local storage and run `helpra-design start --external --state-dir DIR` with the restored path. Keep the original instance stopped while the replacement uses the saved HTTPS origins and Git bindings. Sign in and check project access, source revisions, history, trash, and the Git queue before switching live traffic.

## People and invitations

Open the account menu, then **People**. An Admin may invite another Admin or invite a Member with a default project role. Add an address to bind the invitation to it, or leave the address empty so the invited person can choose their address. The invitation lasts seven days and is accepted once. Copy the link from the creation result and share it privately. If the original link is lost, open the invitation’s copy action and confirm issuance of a replacement. This revokes the previous link.

The active invitations list shows delivery status and lets an Admin revoke a link. Each email address can have one new active invitation. Accepting a link also closes any older active invitations for the same address. With SMTP enabled, Admins can resend a delivered invitation using its current link. For older deliveries, the browser tab that issued the link can resend it while the link is still available there. When the original link is unavailable, the Admin must confirm that a new link will replace it. The employee list opens each person’s assigned projects. Removing a person terminates their sessions and project access while retaining their authorship in history. Changing their default role affects future assignments. Changing their instance role ends their existing sessions. Promotion to Admin clears individual project assignments. When demoting an Admin, select the projects to assign with the new default role. The last active Admin remains protected.

The **Roles** section manages the seven project permissions. The permissions on Designer, Client and Developer can be edited. Admin always has full instance access. To remove a custom role, first replace it in default roles and project assignments and revoke any active invitations that use it.

## Profile and account recovery

In **Profile**, save a name change or change your password by entering the current password. A password change keeps the initiating browser signed in under a new session and ends the account’s other sessions.

With mail delivery configured, email change requires the current password, a six-digit code sent to the old address, and an explicit confirmation using the link sent to the new address. The code is valid for ten minutes and has five attempts. The new link is valid for thirty minutes. A different browser can confirm the link and then sign in using the new address. Existing sessions are revoked.

Without mail delivery, ask an Admin to verify your identity and issue a recovery link from your expanded row in **People**. The Admin confirms with their own current password and shares the link privately. Your old sessions end immediately. Set a new password using the link to activate the replacement address. An operator can recover the last Admin by stopping the instance, running `helpra-design admin recover --state-dir DIR` in an interactive terminal, then restarting the instance. This operation requires access to the instance’s private state and is recorded in its security history.

Account API collections use `/api/external/admin/users` and `/api/external/admin/invitations`. The current browser account uses `/api/external/me`. Invitation and email-link secrets are sent in a same-origin JSON POST with a CSRF token after a browser opens the corresponding document. List requests support `offset`. Account updates and deletions require `If-Match` with the version in quotes.

## Project access

Admin has access to every project and design system without a project membership. Members need a membership to open a project. The role assigned when they join applies unless Admin sets a project override. Every active account can read the design system catalog and its contents.

| Preset | Permissions |
| --- | --- |
| Designer | Edit canvases, pages, artboards and annotations. Read, write and draw in discussions. Set approval status and manage design systems. |
| Client | Read, write and draw in discussions. Approve artboards or return them for rework. |
| Developer | Read and write in discussions, inspect assigned designs, and export images. |

Memberships and role definitions are checked on each request. Setting the design system or component directories for a project requires `canvas.edit`. Archive and purge of a design system require `design_systems.manage` and are limited to its creator for Members. The default role and roles in active projects supply instance permissions. Shared system edits also require permission in each affected project.

In **Project access**, an Admin can add Members, assign or clear a project override, rename a project, or move it to the trash.

The browser Admin can list and create roles at `/api/external/admin/roles`, then update or delete roles by ID. Updates and deletes require `If-Match` with the current version in quotes. Presets can be edited. Admin itself is fixed. The membership endpoint is `/api/external/admin/projects/<projectKey>/members/<userId>`. Use `If-None-Match: *` to add an existing Member, or `If-Match` to change or remove a membership. The signed-in browser sends its CSRF header on changes.

Project archive immediately removes access. Restore uses the returned archive ID. For permanent deletion, send the current password to `POST /api/external/projects/<projectKey>/purge-confirmation` with the archive version in `If-Match`. Pass the returned one-time confirmation in `X-Helpra-Confirmation` to `design_purge_project`.

Image exports, current project source ZIPs, and full source archives have separate permissions. Current source requires `canvas.edit`. Full archives include saved history and review data and require Admin. Download tickets are single-use and bound to the credential that obtained them.

## Git and mail

An Admin can connect GitHub or GitLab under **Git and mail**. Enter a named profile, an HTTPS origin, and an access token. Saving checks the account and its repository listing. The settings display the connection state and the number of projects using each profile. Remove its project bindings before deleting a profile or changing its Git server.

GitLab bindings require the `api` scope or the pair `read_api` and `write_repository`. Helpra Design verifies the token’s scopes through GitLab and shows read-only access when it cannot confirm write permission from GitLab's scope response. Saving a binding checks the current scopes again.

In **Project access**, expand a project and select a verified profile, a repository and a branch. Enter a repository-relative folder or choose the repository root by leaving it empty. A repository branch can serve multiple projects with disjoint folders. Each binding records the selected branch head and displays **Waiting for first sync**. For an empty folder, choose **Send sources to an empty folder** to publish the initial snapshot. For an empty repository, enter the first branch name, save the binding, and confirm **Create branch with source**. The server checks the destination before publishing. For an existing copy of the project, use **Pull from Git** to validate and adopt its portable sources.

Each accepted Web or MCP source edit is saved on the server and queued in project order. Supply the current revision and reuse the same operation ID for an identical retry. The project header and **Project access** show the queue state and last confirmed commit SHA. The worker resumes after a restart and checks the branch before retrying a push. Git receives the changed portable files under the bound folder. Comments, workflows, entity trash, and other operational data stay on the server.

Install Git on the server to use synchronization. Use **Retry** after restoring the profile credential or the branch's write access. For an independently advanced branch, **Pull from Git** checks for a fast-forward against the saved base. If a queued edit overlaps an upstream source change, the queue remains blocked and the editor keeps the local revision. Changes outside the bound folder can advance the base of the queued edit after Admin confirmation. Finish the queue before changing its binding.

For projects imported from Git, automatic and manual sync keep the name and design-system selections set during import, even when Git temporarily matches them. A design-system selection made in Studio is recorded once Git acknowledges it. Other source fields still accept upstream changes. Updates to a registered shared design system are tracked separately from the project's Git sources. If sync stops on a conflict, the Home project row explains the reason to anyone who can view the project. **Pull from Git** opens the project's repository controls for an Admin. Pull reports a source mismatch when it detects local changes at the same Git head.

GitHub.com and GitLab.com use their public HTTPS API endpoints. The operator can allow additional Git HTTPS origins and SMTP host-port pairs through the environment at startup.

```sh
export HELPRA_DESIGN_EXTERNAL_GIT_ORIGINS='{"https://git.example.com":[]}'
export HELPRA_DESIGN_EXTERNAL_SMTP_ENDPOINTS='{"smtp.example.com:587":[]}'
```

Each value is a JSON object keyed by the exact destination. An empty array allows its public IP addresses. For a private endpoint, list the permitted IP ranges in CIDR notation. Every address returned by DNS must satisfy the rule. Loopback, link-local and instance metadata addresses are blocked. The service verifies the peer address, TLS certificate and server name. Git requests use the chosen provider’s API path and decline redirects. For a private CA, add it to the system trust used by Git and to Node’s trust via `NODE_EXTRA_CA_CERTS` at startup.

Enable SMTP and enter the host, port, TLS policy, sender and credentials as required by the server. Port 587 commonly uses required STARTTLS and port 465 uses implicit TLS. **Send test email** checks delivery to the address you enter. **Save** verifies the settings and enables automatic delivery for new addressed invitations and email changes. Invitations remain available to copy. SMTP uses the sender domain for EHLO and Message-ID when valid. The outbox retries temporary failures with the same Message-ID. When an Admin requests a resend after delivery, it uses a new Message-ID and reuses the encrypted link saved with the last delivery. The outbox clears that encrypted link when the invitation is used, revoked, replaced or expired. Replacing or switching off the configuration ends work queued for the previous transport.

Tokens, SMTP passwords and pending mail use authenticated encryption. Keep a separate protected backup of the instance’s `account-master.key` alongside each database backup. Exclude credentials and query values from HTTPS proxy logs. To rotate the key, stop the instance, run `helpra-design admin rotate-key --state-dir DIR`, and restart. The command resumes an interrupted rotation with the same new key. Previous keys remain available for live email challenges and backup recovery.

## Preview and client connections

Preview URLs are short-lived and scoped to a saved render or component preview. The preview host can serve those URLs without the editor cookie. Keep `/p/…` out of proxy logs and disable caching for preview responses. Disable proxy buffering on event streams. Role, membership and credential changes invalidate affected preview URLs, downloads and open streams.

The editor shares its authenticated `GET /api/events` stream across tabs in the same browser session. The request uses up to 64 repeated `workingCopyIds` parameters, or an empty `workingCopyIds` value for Home alone. The service checks every requested copy independently and rechecks access on the open stream. Losing access to a copy stops its updates while the session and other authorized copies stay subscribed.

## Artboard workflow, history and trash

Open **Project statuses** in **Project access** or in the Canvas review panel. The four groups show their current statuses and assignment counts. The settings let you add, rename, recolor and reorder statuses. Archiving in the editor moves assignments to the category default, including assignments on artboards in the trash.

The artboard chip and the review panel use the same project status IDs. The panel lets you filter by status and assign a status to a selection of artboards. **History** shows project events and supports a selected-artboard filter.

Admins and members with `canvas.edit` on the project can delete a canvas from the expanded project on **Home** when at least two canvases are visible. Open a remaining canvas and choose **Review → Trash** to restore artboards, pages or canvases in place. A member without `canvas.edit` on that project receives HTTP 403 when calling the delete, Trash list or restore API.

Each project starts with four categories and one permanent default status in each category. The category IDs are `in_progress`, `pending_approval`, `needs_rework` and `approved`. A user with `canvas.edit` can create, rename, recolor, reorder and archive custom statuses. Moving a status to another category also requires `approvals.set_status` or the Admin role. If artboards use the status, send the current review revision and confirm the affected count. Archiving an assigned status requires a replacement from the same category.

Read the catalog with `design_list_workflow_statuses` and current assignments with `design_get_artboard_workflow`. Write with `design_manage_workflow_statuses` or `design_set_artboard_workflow`. These operations are available through MCP and `POST /api/operations/<name>`. Status changes require `approvals.set_status` and are attributed to the signed-in account. Send the source and review revisions and a stable operation ID. The v2 assignment API also requires the workflow version. The legacy approval API continues to use the four categories. Imported v1 approval receipts retain their IDs and fingerprints. A retry of an imported approval returns HTTP 409 (`operation_conflict`) because a v1 receipt stores only a fingerprint and sequence. Use a fresh operation ID and current revisions for a new change.

Read project history at `GET /api/external/projects/<projectKey>/events`. Use `entityKind`, `entityId`, comma-separated `actions` and `limit` to filter. Add `includeDetails=true` for the saved names of deleted and restored objects. Send the returned `nextCursor` as `after` for the next page. Access and cursor validity follow current project membership. Each entry retains the actor's display name and the status labels and colors recorded at the time.

Deleted artboards, pages and canvases leave the live project and remain available in `GET /api/external/projects/<projectKey>/trash` to users with `canvas.edit`. Add `includeDetails=true` for the saved names and parent availability. Restore a selected entry with `POST /api/external/projects/<projectKey>/trash/<trashId>/restore` and send `operationId`, `expectedRevision`, `expectedVisibilityVersion` and the entry's `expectedVersion`. Restore a deleted parent before its child. Discussions and approval assignments become visible again with the restored artboard. Access links issued before a visibility change expire immediately.

Status changes and entity deletion or restoration leave the Git tree and the source revision unchanged. Submit source edits and deletions as separate operations. When you edit a visible descriptor, send its current file hash and content revision. The source retains references to trashed items so they can appear at their saved positions after restoration. Full source downloads are available once the relevant items have been restored. Image exports use the visible project. Full archives include the category-compatible approval checkpoint and a versioned workflow projection.

## Personal CLI and MCP access

Use the exact HTTPS control origin in the CLI. Each origin has its own saved login.

```sh
helpra-design login https://design.example.com
helpra-design whoami https://design.example.com
helpra-design mcp --origin https://design.example.com
helpra-design logout https://design.example.com
```

Browser sign-in opens a consent screen that identifies the account, terminal, and server. On a machine without a browser or over SSH, the CLI prints a sign-in URL and a comparison code. Use `--device` to choose this flow explicitly. Open the URL in a browser, compare the code, and approve or cancel there. Use `--device-name` to name the device in the account settings.

The CLI uses macOS Keychain, Windows Credential Manager, or Linux Secret Service when available. On a headless machine it uses a private file. The per-user directory and files use owner-only POSIX permissions or a Windows DACL for the current user. The default directory is `~/.helpra/design-login`. Set `HELPRA_DESIGN_CREDENTIALS_DIR` to choose a different private directory or `HELPRA_DESIGN_CREDENTIAL_STORAGE=file` to save new logins in the private file. If the connection is interrupted during token rotation and the new token cannot be recovered, sign in again. Logging out revokes the connected device or PAT saved for that origin.

In **Access tokens**, enter your current password to create a PAT that expires after 7, 30, or 90 days. Copy the secret when it appears. The list shows each token's name, display prefix, expiration, and last use. Revoke a token or a connected device on the same page to end its access immediately. Use `helpra-design login <URL> --pat-stdin` to read a PAT from standard input or a hidden terminal prompt. For an environment-supplied secret, pass the variable name with `--pat-env NAME` to `login` or `mcp --origin <URL>`.

**MCP settings** on the external Home copies a stdio configuration with `--origin`. The same credential can authorize requests to the control origin’s `/mcp` endpoint when the client supports personal Bearer credentials. Send the token in the `Authorization` header. The server returns an OAuth discovery challenge for unauthenticated MCP calls. An OAuth access token is issued for one resource, such as `/mcp` or `/api`. Each tool call checks the token, its scopes, and the owner’s current project rights. A permission change closes affected stateful MCP sessions. Reconnect to retrieve the current tool list.

Each account can keep up to eight stateful HTTP sessions. A session expires after 20 minutes without an active request or stream. At capacity, a new connection can replace the account’s least recently used idle session. Up to 16 POST requests without a session ID can be in flight per account, including initialization and stateless calls.

Run `helpra-design mcp` to connect to the local daemon.

## Connect Orca or T3 Code

Run the bridge on the workstation that runs your IDE. Open the IDE indicator in Helpra Design to copy the command for your server.

```sh
helpra-design login https://design.example.com
helpra-design bridge --origin https://design.example.com
```

You can also run `helpra-design bridge --origin https://design.example.com --pat-env HELPRA_DESIGN_PAT` with a personal token that grants Read and Review. Leave the bridge running while you use it. The indicator shows your connected workstation and the available targets. Open Helpra Design in the active Orca worktree to make its chat available.

For T3 Code, bind the project to its local checkout first. Copy the `workingCopyId` from the project URL in Helpra Design. Add `--thread THREAD_ID` when you need to disambiguate a local project.

```sh
helpra-design bridge bind --origin https://design.example.com --working-copy WORKING_COPY_ID --root ./my-project
```

Select the recipient for the project before sending a comment. Drawing screenshots are written on the workstation and passed to the selected local chat. If the receipt says delivery is unknown, check the chat before confirming a retry. Stop the bridge with Ctrl+C or revoke its PAT or connected device in account settings.

Run `helpra-design bridge` for the local app. LAN installations continue to use `helpra-design orca-bridge`.
