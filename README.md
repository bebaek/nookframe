# Nookframe

Licensed under the [MIT License](LICENSE). Third-party dependencies retain their
own licenses.

A single-user, persistent personal workspace with mobile web chat and a private terminal tab. One Node server owns
a lazily started `pi --mode rpc` subprocess per open chat thread (up to four). Closing a browser does not stop a task.
Includes an optional Gmail/IMAP CLI with local drafts, explicit sending, and a
chat-discoverable mail skill.

The agent engine is Pi; its package, CLI, and `PI_*` settings retain their names.
Browser cookies and local Podman examples retain legacy `pi-workspace` names for
compatibility. Preserve existing data volumes when upgrading, and never run two
instances against the same persistent state.

Keep deployment URLs, account identities, operational logs, and private runbooks
outside this repository. Documentation examples use placeholders, not live setup
details.

## Native installer (existing trusted checkout)

Install Node.js 24+ from a distribution that includes npm, and verify that
`node --version` and `npm --version` work in your shell. Native builds also
require Bash, Python 3, make, and a C++ compiler. From the Nookframe checkout:

```bash
# 1. Install (existing Pi + token authentication by default).
make install-native
# For tokenless access on a private single-user host:
# make install-native NATIVE_INSTALL_ARGS=--local

# 2. Close terminal Pi for any chats you will open in Nookframe.
# Existing credentials/settings are reused; no separate login.

# 3. Choose one: start in the foreground, or install the Linux user service below.
.local/start
```

Open **http://localhost:3000**. For token authentication, read `.local/access-token`
privately in your editor and enter it in the browser. Never commit or log the token.

Defaults: loopback-only port **3000**, new-chat workspace **`.local/workspace`**,
existing Pi profile **`PI_CODING_AGENT_DIR` or `~/.pi/agent`**, application state
**`.local/state`**. Native installation now defaults to an **existing-Pi PoC**:
Pi must be a stable **1.x release, version 1.5.0 or newer**, installed with the
official `pi.dev/install.sh` installer or npm, resolved from `NOOKFRAME_PI_BIN`
or `PATH`. Nookframe checks `pi --version` and executes the selected launcher
directly, preserving its managed Node/runtime setup. Required RPC read commands
and the selected session are checked when opening a chat. Prereleases, older
versions and unknown major versions are rejected; there is no silent bundled
fallback. Existing-Pi mode requires Node.js 24+ on macOS or Linux. The pinned dependency still supplies the
RPC client and session reader, but foreground agents use your installed CLI.

Existing chats across projects are listed in place with their project paths.
Each resumes in its original working directory with Pi restoring its model.
New chats use Pi's normal cwd-grouped session layout. An absolute
`PI_CODING_AGENT_SESSION_DIR` selects a flat custom session directory; if you
use a `sessionDir` setting, supply that environment variable explicitly.
Symlink session roots/directories/files are not supported in this PoC.

**One UI at a time per chat:** close terminal Pi before opening that chat here.
Stop Nookframe and wait for it to exit before resuming the chat in terminal Pi.
Closing a browser tab does **not** stop its agent. Locks only coordinate
Nookframe writers, not ordinary Pi processes. Concurrent terminal/browser
writes can corrupt history. No automatic handoff or attachment to a live Pi
process is provided. Background jobs are not supported in this mode.
The terminal tab is a separate shell, not the selected chat's Pi process.
Project extensions and skills run with your host-user privileges.

Use `bash scripts/install-native.sh --isolated` for the previous dedicated
`.local/agent` profile and bundled CLI, then log in with
`PI_CODING_AGENT_DIR="$PWD/.local/agent" ./node_modules/.bin/pi`.
Existing launchers and container/manual deployments are unchanged; the server
uses this PoC only when `NOOKFRAME_PI_MODE=existing`. No sessions are migrated
from the legacy `workspace-sessions` directory.
The installer builds this checkout and creates the launcher. It does not use
sudo, register a service, start the server, or overwrite an existing launcher.

### Optional Linux host utilities

From a host terminal, preview and install useful distro packages:

```sh
make native-tools-plan
make install-native-tools
```

This uses `apt-get` or `dnf` and invokes `sudo` if needed. It installs `tmux`
(for persistent Terminal panes across browser reconnects), `jq`, `rg`
(`ripgrep`), `curl`, `flock` (`util-linux`), and Beautiful Soup 4 for Python 3
(`import bs4`). The restart helper needs both `curl` and `flock`. On Debian and Ubuntu, it also installs `python-is-python3`
so `python` runs Python 3. On other systems, install these tools using your package
manager. This does not install Node.js or Pi, upgrade the system, or modify
services. Neither native install target runs it automatically.

### Run continuously with Linux user systemd

From a **host terminal** with a working `systemctl --user`, as the regular
user who owns the checkout (no `sudo`), run the following **instead of**
`make install-native`. For an existing checkout service or launcher, see the
[migration instructions](docs/native-restart.md#migrate-an-existing-checkout-service).

```sh
make install-native-service
systemctl --user status nookframe.service
journalctl --user -u nookframe.service -f
```

Open **http://localhost:3000**. For token sign-in, read
`~/.local/state/nookframe/access-token` privately. The service starts from
`~/.local/share/nookframe/current`, not the checkout. Releases and persistent
data honor `XDG_DATA_HOME` and `XDG_STATE_HOME`, respectively. Keep the Node.js
installation selected at setup in place. The service does not source shell
startup files or inherit the installing shell's environment. For persistent
settings such as `PORT` or `WORKSPACE_DIR`, use a drop-in via
`systemctl --user edit nookframe.service` (under `[Service]`, add e.g.
`Environment=WORKSPACE_DIR=/absolute/project/path`). If you change `PORT`,
also [configure the restart helper's port](docs/native-restart.md) before
using `make restart`.

To start at boot and keep running after your last login session ends, enable
lingering for this account:

```sh
loginctl enable-linger "$USER"
```

If policy denies this, ask the host administrator. The installer does not change
linger settings or replace a different existing unit. Use `make restart` from a
host terminal or `make queue-restart` from Nookframe to restart the installed
release without rebuilding. Use `make update-native` or
`make queue-update-native` to build and deploy a committed version from any
trusted checkout. See [native maintenance](docs/native-restart.md).
To stop the service and disable automatic startup without deleting any data,
run `systemctl --user disable --now nookframe.service` from the host terminal.

For a foreground launch in a different workspace, stop the server first, then run:

```bash
WORKSPACE_DIR="$HOME/projects/my-project" .local/start
```

For a permanent choice, set `export WORKSPACE_DIR="/absolute/project/path"`
in `.local/start`. In existing-Pi mode the workspace is the working directory for **new** chats;
existing chats retain their own working directories. In isolated mode it is
shared by all chat threads. It is not chat storage or a sandbox. Use separate profiles/state for unrelated
projects rather than repurposing existing conversations.

Manual tokenless startup uses `NOOKFRAME_LOCAL_ACCESS=1` instead of
`ACCESS_TOKEN_FILE`. It requires `HOST=127.0.0.1`, an HTTP `PUBLIC_ORIGIN` whose
hostname is `localhost` or `127.0.0.1`, and no additional allowed origins. Open
that exact origin. HTTP and WebSocket requests enforce the exact Host, loopback
peer, Origin and browser fetch metadata, and reject forwarding headers.
The browser automatically receives a normal HttpOnly session; sign-out revokes
that session, but reloading grants local access again.

**Tokenless mode trusts every local user/process.** It is not a sandbox. Never
proxy, tunnel, or port-forward this listener: a raw TCP tunnel can look local
and cannot reliably be detected. Keep token authentication for remote access
and multi-user hosts. Tokenless sessions are invalidated on server restart.

## First run without containers

Requires Node.js 24+ with npm, Bash, Python 3, make, and a C++ compiler (for node-pty).
Run these commands from this directory:

```bash
npm ci --ignore-scripts
npm rebuild node-pty --foreground-scripts
npm run build
mkdir -p .local
node --input-type=module -e 'import { randomBytes } from "node:crypto"; import { writeFileSync } from "node:fs"; writeFileSync(".local/access-token", randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" })'
```

Set up a **dedicated** pi profile (do not mount/copy your entire home directory).
For subscription/OAuth login, start the installed CLI and use `/login`, choose a
model, then exit. Alternatively supply a supported provider API-key environment
variable when starting the server.

```bash
PI_CODING_AGENT_DIR="$PWD/.local/agent" ./node_modules/.bin/pi
ACCESS_TOKEN_FILE="$PWD/.local/access-token" npm start
```

Open **http://localhost:3000**, then paste the token from `.local/access-token`.
The token is submitted once to the same-origin login endpoint, never in a URL.
A separate opaque HttpOnly cookie keeps this browser signed in for 30 days,
including across page reloads and server/container replacements. The app does not
store the access token in localStorage or sessionStorage. Transient disconnects
reconnect automatically. Use your editor/password manager to read/store the token;
don't commit it or put it into logs.

Try: **“Create hello.txt in the current workspace containing hello from pi.”**
The default workspace is `.local/workspace`, not this application's source tree.
For frontend changes, rebuild with `npm run build`; `npm run dev` runs only the
TypeScript backend against already-built frontend assets.

Local execution is **not sandboxed**: pi runs as your host user. Prefer the
container before enabling integrations or handling untrusted content.

## Response images and Markdown

Assistant responses render Markdown, including while streaming. Use `\(…\)` for
inline math and `\[…\]` on its own lines for display math. Single dollar signs
stay literal. The source toggle and Copy button preserve the original Markdown.
Raw HTML and unsafe links are disabled. External images are shown as links, never loaded
inline; the browser's same-origin image policy remains unchanged.

Image blocks returned by tools (for example, reading a PNG screenshot) appear in
the tool card. Image blocks in assistant messages also appear inline. Click an
image to open it full size in a new tab. Delivery requires a signed-in browser;
no filesystem paths or base64 image data are exposed in chat snapshots.

Previews accept PNG, JPEG, and WebP, with at most four distinct images per message,
6 MiB input per image, and a 32 MiB active-transcript input budget. Unsupported or
excess blocks are omitted. A disposable decoder rejects invalid/animated images
and inputs above 25 megapixels, strips metadata, preserves transparency, and
bounds previews to 2048 pixels and 6 MiB. Decode failures show an unavailable
placeholder. The preview cache is reconstructed from session image blocks on
restart/thread switching and pruned with the displayed transcript.

Markdown can embed registered `/response-images/<id>`, `/photos/<id>`, or
`/artifacts/<thread-key>/<image-id>/preview` URLs. Merely including a local path
does not expose that file.

### Publish generated or downloaded images

The bundled **images** skill teaches the agent to use `imagectl`, rather than
invent filesystem-based URLs. The container installs this command for both the
agent and terminal:

```text
imagectl context
imagectl publish THREAD /absolute/path/to/image.png "Image description"
```

Each chat agent receives a fixed `NOOKFRAME_IMAGE_THREAD_ID` binding. `context`
returns that agent's thread ID and a private per-thread output directory; changing
threads in a browser cannot redirect another agent's images. The shared terminal
has no selected thread: use `imagectl --thread THREAD context` and
`imagectl --thread THREAD publish THREAD FILE DESCRIPTION`, taking the thread
filename from the chat URL fragment. An agent cannot override its binding with
`--thread`. The legacy global `active-thread.json` is never used for publishing.
Create or explicitly download the desired image into that directory, then pass
that exact thread ID to `publish`. The command returns JSON with ready-to-use
`markdown`, a preview URL, a full-size view URL, and a download URL. Files outside
that directory, symlinks, and thread IDs mismatching the binding are rejected. There is no arbitrary
filesystem endpoint or server-side URL-fetching proxy. Public image sources
should be credited and their licenses respected.

Publishing supports static PNG/JPEG/WebP up to 20 MiB and 25 megapixels. A bounded
worker fully decodes the image before publication. The WebP preview fits within
2048 pixels and 6 MiB, strips metadata, and preserves transparency. Full-size
views and downloads preserve **the exact original bytes, including metadata**;
do not publish sensitive metadata unintentionally. Markdown image clicks open
the full-size view, while the download link returns an attachment.

Artifacts are immutable copies under `STATE_DIR/image-artifacts`, associated with
the originating thread. They survive source-file removal, reloads, thread
switching, and service restarts. All reads require a signed-in browser; this is a
single-user workspace, so signed-in browsers can access artifacts across
threads. Artifacts have no automatic expiry or eviction and are limited to 256
images and 512 MiB per slot (publication reserves worst-case preview space).
When full, publishing fails without deleting existing images. Include this
folder in state backups; any removal should be an explicit operator action.
The staging/source folder `STATE_DIR/image-output` is not the durable source and
is not included in the artifact quota. Sources may be removed after publication.

For a native checkout, the equivalent command is
`NOOKFRAME_IMAGE_STATE_DIR=/path/to/state npm run image -- --thread THREAD context`
(or `publish` with the same binding and arguments). Agents receive the state
directory and thread binding automatically; terminals receive only the state directory. This is not a filesystem
sandbox: the agent still has its normal shell access.

The public-image publishing tests use a checked-in 330 × 330 thumbnail of NASA's
public-domain Apollo 17 photograph (38 KB), with provenance and checksum in
`test/fixtures/images/README.md`. A compressible high-resolution image generated
at test runtime separately verifies resizing and transparency. Tests do not
depend on remote image availability.

## Browser sign-in

- Sign in once per browser with the existing access token. An upgrade from the
  old memory-only login needs one final sign-in to establish the cookie.
- Cookie: HttpOnly, SameSite=Strict, fixed 30-day expiry, host-only and Secure on
  HTTPS (`__Host-` prefix). HTTP localhost development uses a non-Secure cookie.
- Only hashes of randomly generated browser credentials are persisted, atomically,
  in `$STATE_DIR/browser-sessions.json` (`/data/state` in the container). Keep this
  directory persistent. Up to 64 logins are retained; the oldest is evicted beyond
  that limit. Never log cookie values or login request bodies.
- **Sign out**, in **Settings**, revokes this browser login server-side, clears its cookie, and closes
  associated chat/terminal connections across tabs. Other browsers remain signed
  in. Agent tasks and the shared shell continue running; signing out is not Stop.
- Rotating the web access token and restarting the server invalidates all browser
  logins. Removing the session-store file while the server is stopped also revokes
  them. A backup restore can restore previously revoked entries; rotate the access
  token after a security-related restore.
- Login/logout require the exact configured Origin; WebSockets retain the same
  origin check and authorize before sending data or opening a shell. Browsers send
  an auth frame without the token; trusted CLI clients can still use token frames.
- Use only trusted devices. Cookies confer shell-equivalent access even though
  JavaScript cannot read them. Private browsing, clearing cookies, expiry, or token
  rotation requires signing in again.

## Chat layout and threads

Choose **Chat**, **Terminal**, **Preview**, or **Settings** from the header tabs
or the mobile view picker. Press **Ctrl+Shift+Enter** (**⌘+Shift+Enter** on Mac)
to switch between Chat and Terminal, even while typing in either view.
In Chat, open **Thread** to switch or create threads or change the model.
The panel overlays the transcript rather than shrinking it. Close with its
close button, Escape, or a click outside. A small context line identifies the
active thread/model. The composer starts at one line, grows up to 144px, and keeps
Send alongside it; Stop appears while working. Tool output starts collapsed,
including running tools, and reading earlier messages prevents auto-scroll.
The layout uses the browser's native Popover API (current Chrome/Safari/Firefox).

In Chat, open **Usage → OpenAI Codex quota → Refresh** for an account snapshot:
percent remaining and reset times for the reported primary and secondary windows.
This is separate from conversation tokens and the context window. It uses the
Nookframe Pi profile's **OpenAI Codex (legacy)** login (set it up with `pi` →
`/login` in Terminal); the active model can stay unchanged. OpenAI API keys don't
provide this quota. Checks are manual, and the unofficial usage endpoint may change.

Use **Settings → Notifications → On** to opt in. On HTTPS with persistent server state,
Nookframe subscribes this browser to encrypted Web Push. Server-observed run
completions (including failures and stops) notify even when the page is suspended
or closed. Push is suppressed on all devices when the completed conversation
is visible and focused on any signed-in device connected to this server. A focused
tab showing a different conversation does not suppress it. This is a single-user
workspace; invalid or expired logins do not count, and separate server slots do not
share live focus state. Focus
is reported on visibility/focus changes and renewed every 15 seconds; stale reports
expire after 45 seconds so a suspended page cannot silence notifications indefinitely.
The suppression happens before sending push, not by silently discarding incoming
push events (which can trigger browser fallback notifications). Push notifications
display generic text by default, never conversation titles. Enable **Show response
summary** in Settings to show the final
assistant response's first paragraph, with common Markdown stripped and capped at
160 characters. No additional model call is made. Progress/tool output, failed or
aborted responses, and empty previews fall back to generic text. Summaries can
appear on lock screens; the preference is off by default and saved per browser
push subscription (shared by tabs of that browser). Turning it off cannot retract
already delivered notifications. The encrypted payload carries the opaque
conversation identifier for navigation and, only when opted in, the summary. Each completion
in a batch gets its own destination and notification tag.
Clicking searches Nookframe tabs across windows for the exact conversation and
asks each live tab for its current conversation, then tries to focus a match on
desktop and other mobile browsers. Firefox Android instead opens the exact
conversation URL directly: it can report successful focus while displaying its
last active tab. This narrow user-agent workaround may create a new tab, but does
not navigate unrelated tabs away from drafts. Desktop-site/user-agent overrides
may prevent Firefox Android detection. Cached browser tab URLs are not trusted
after in-app navigation.
Discovery times out after 800 ms for unresponsive tabs. A resolved focus result is
accepted without requiring its potentially stale `focused` field to be true.
If discovery fails, no matching tab exists, or focus fails, it opens the conversation URL in a new
tab. Unrelated tabs are never navigated away from unsent drafts. Browser/OS policies
still control activation. Older notifications without a destination open the home
page. Enable each device separately; controls report push setup status.

Delivery depends on internet access, browser/OS background access, and the browser
vendor's push service (Firefox/Mozilla, Chromium/FCM, or Apple). Push is best effort:
transient failures are not retried, notifications expire after one hour, and
simultaneous completions can coalesce. Server downtime is not replayed. No external
account or manual VAPID-key setup is needed. The server generates private VAPID keys
and stores subscriptions in `STATE_DIR/push.json` (mode 0600); treat that file as
credentials, preserve it across restarts, and never commit it. Each server's state
directory must have a single writer. Outbound HTTPS to the supported vendor push
hosts is required. Login expiry/token rotation invalidates subscriptions; sign-out
removes the current login's subscription. Sign in again to renew it.

If background push cannot be enabled, local notifications still work while the
page stays connected. These notify only outside the focused conversation and
open the originating conversation. Reconnection does not replay missed local
notifications. Unsupported workers fall back to basic desktop notifications.
Turning **Notifications** off removes this login's push subscription and turns off local
notifications in this tab; other open tabs may retain their own local preference.
The worker does not intercept requests or cache pages. Permission is requested
only after clicking Enable. OS focus policies may prevent raising a window.
There is no separate approval-needed or stalled-run detection yet.

Inside **Chat → Thread**, use **Thread** to resume a conversation or **New thread** for a blank one.
**Search threads**, above the selector, immediately filters titles and searches saved
user/assistant message text after a short typing pause. Searches are case-insensitive;
all words must match, and double quotes group an exact phrase. Up to 50 matching
threads appear with excerpts; click a result to open it. Search uses Pi's session
loader over the same accessible threads, without an index or changes to session files.
Tool output and attachments are not searched.
Fresh visits without a thread link and **New thread** both open a new Pi agent
without sending a prompt. The model picker shows that agent’s active model and
available choices, just as it does for an existing thread. The URL immediately
includes `#thread=…` so reloading reopens the selection. Opening a new thread
does not stop work in the previous one. Pi writes the session file at the first
conversation message; until saved, a thread may not survive restart or idle eviction.
Each thread has its own pi JSONL history; all threads share workspace files,
and credentials, but use separate agent processes. Thread titles come from the first user message
(or an existing pi session name). Switching itself makes no model request.

- Thread selection is local to each tab. Switch or create a thread while another
  runs; the picker shows running threads. Tabs viewing the same thread share its agent.
- Commands carry the expected thread ID. Stale commands cannot act on a different
  thread. Prompts and model changes are serialized within each thread.
- A thread owned by another slot offers **Take over on this slot**. The owner has
  30 seconds to **Allow takeover** or **Keep here**. No response offers a separately
  confirmed **Take over anyway**; timeout never interrupts automatically. The
  existing agent must stop before ownership transfers. Old tabs become read-only
  and link to the new slot. Background/uncertain runs cannot be taken over.
- Drafts are kept separately per thread in that browser's memory; refreshing clears
  drafts. Switching does not move an unsent draft into a different conversation.
- The selection is stored in the tab's URL fragment and restored on reload.
  Empty threads get a header-only JSONL file, so they survive restart without
  synthetic messages or an initial model call.
- The existing `workspace` conversation is selected on first upgrade; its file is
  retained. The old `active-thread.json` is used only as a landing-thread preference.
  Missing/corrupt legacy preferences still fail closed at server startup.
- The web's saved model/environment override remains in effect when resuming old
  threads. Without a configured choice, pi's normal session model behavior applies.
- The picker only includes the server-owned `workspace-sessions` directory, not
  independent terminal pi sessions. **Rename thread** saves a Pi session name for
  an idle conversation. See [thread titles](docs/external-agent-runs.md#thread-titles)
  for CLI, API and timer options. **Delete thread** permanently removes the
  selected idle thread after confirmation, including its saved conversation and
  per-thread settings. Tabs viewing it return to an empty selection. Running
  threads and threads owned by another server cannot be deleted. Shared workspace
  files, upload caches, and backups are not deleted. No fork or in-thread branch UI yet.
- Include the entire sessions directory (including `.nookframe` thread settings)
  and legacy preferences in your private backups. See [ownership and lifecycle](docs/session-concurrency.md).
- At most four agents are resident; unviewed idle agents are reclaimed. Shared
  filesystem access is not isolated: use separate worktrees for parallel coding.
- **Active runs** shows participating agents' explicit intent, advisory resource
  claims, and conflicts across slots sharing the same agent directory. Agents use
  the `agent_presence` tool to inspect and update these summaries; chats and tool
  outputs are not copied. Stale/incomplete visibility does not mean resources are
  free. Claims are not locks. See [presence and trust limits](docs/session-concurrency.md#agent-presence-and-advisory-claims).
  Set `NOOKFRAME_AGENT_PRESENCE=0` to disable this integration.

## Client timezone and city

Settings includes browser-local context preferences. Timezone sharing is
on by default, detected with `Intl.DateTimeFormat().resolvedOptions().timeZone`;
leave the override blank to detect it again on each message. You can override it
with an IANA timezone or disable sharing. Approximate city sharing is off by
default and requires a manually entered city. Automatic browser location sharing is
on by default and requests browser permission (HTTPS or localhost required). Denial,
timeout, or unavailable location does not block chat; manual city remains a fallback.
Coordinates are rounded to two decimals before transmission and validated/rounded
again server-side. They stay in page memory only, not local storage. Location is
sampled when the page opens or sharing is enabled; toggle off/on to refresh or retry.
Disable “Share approximate browser location” to stop sharing on future messages.

Preferences stay in this browser's local storage (including across sign-out).
Only enabled fields accompany a prompt. A bundled Pi extension holds them in memory
for that run and adds labeled, untrusted hints to model requests, not session entries,
chat snapshots, or application logs. Missing context clears previous hints, and
settlement/session replacement clears them too. A city is not verified live location;
client timezone/location is distinct from the server or home location. The model
provider receives shared hints, and answers or tool calls can mention them and thus
persist in normal conversation history. Disabling sharing affects future messages,
not already submitted runs or previous answers.

## File uploads and downloads

Use **Attach files**, paste, or drop files into the composer. Up to four files
and photos combined can be sent, each at most 20 MiB. Non-photo files retain
exact original bytes; filenames are normalized for safe downloads. The draft
shows filename, size, and upload status. Sent files have download links in the
transcript, including after reload. Text-only models can use non-photo files
through the agent's local file tools; binary format support depends on those tools.

The bundled **files** skill provides generated downloads:

```sh
filectl context
# Write the output inside the returned directory, then:
filectl publish /absolute/path/to/output.csv
```

Return the command's `markdown` link to the user. Agents are bound to their own
thread; terminal users must supply `filectl --thread THREAD` before the command.
Only copies published from that thread's output directory can be downloaded;
symlinks and arbitrary filesystem paths are rejected. Downloads are always
attachments with `application/octet-stream`, never inline executable content.

For uploaded or published `.html` and `.htm` files, **Preview** opens the file
in a separate workspace tab. Choose earlier files from the current conversation
or download the original. Previews support up to 2 MiB of UTF-8 HTML with inline
CSS and embedded raster images. Scripts, links, forms, and external resources
are disabled. Raw HTML in chat messages is still ignored.

Uploads and downloads require browser authentication; uploads also require an
allowed Origin. File IDs are resolved within their originating thread. Like
chat histories, all files belong to the one authenticated Nookframe owner—not
separate per-conversation users. Uploaded content is untrusted, not executable
instructions. Do not upload secrets or publish files containing credentials.

Files live in `chat-files/` under the configured state directory, with generated
staging outputs in `file-output/`. Shared state makes them available across slots.
Include these directories in backups. The durable store is capped at 512 MiB
and 1024 files; reaching the cap rejects new files without deleting old ones.
Unsent generic uploads also persist, and deleting a conversation does not delete
its files. Automatic expiration and a file-removal UI are not included yet.
Photo processing and expiration remain separate, as described below.

## Photo attachments

Attach phone photos (including HEIC/HEIF), paste screenshots, or drop images onto
the composer. Up to four photos can be sent with or without a caption. Photos
are auto-oriented, resized to 2048 pixels, converted to JPEG, and stripped of
metadata. The selected model must support images. Uploads and history images
require browser sign-in; sent images persist in Pi's session history.

See [Chat photos](docs/photos.md) for limits, privacy, cleanup, and validation.

## Terminal tab

After signing in, select **Terminal**. This opens one shared Bash PTY in the
workspace, independent of chat/RPC. Run `pi` for the interactive TUI and `/login`.
Pi uses the same provider credentials, but a normal new CLI session rather than
the chat's selected web session. Do not explicitly open/resume the chat
session in another pi process. There is no maintenance mode or automatic restart;
concurrent commands/agents can edit the same files or refresh credentials.

- If `tmux` is on the server's PATH, the tab creates or attaches to session `shared`
  on a dedicated socket (independent of your personal tmux sessions). From chat's shell,
  use `tmux -S "$NOOKFRAME_TMUX_SOCKET" list-panes -s -t shared`
  to identify a pane. This does not automatically send terminal output to chat.
  If tmux is missing or fails to launch, the tab prints a notice and opens plain Bash.
- The shell starts lazily, survives tab switches and browser disconnects, and is
  shared by all authenticated terminal connections (not separate user sessions).
- Refreshing restores the browser login, then reattaches to the running shell.
  There is **no server-side terminal replay**: disconnected output is discarded.
  A forced resize requests a TUI redraw on attachment; Ctrl+L redraws a shell.
  tmux can redraw its panes and retains pane history until the session ends.
- After tmux detach or shell exit, **Open terminal** reattaches or starts a fresh shell. Container restarts, deploys,
  and any maintenance shutdown end all terminal processes.
- Terminal transport uses the same browser session/origin checks as chat, a separate
  WebSocket path, heartbeat, payload limits, and bounded socket buffering.
- The app neither logs terminal input/output nor sends it into chat/model context.
  The first pane uses the same shell startup as tmux splits. Shell history follows
  your normal settings, including in the plain Bash fallback. Use masked credential
  prompts rather than typing secrets into commands that may be saved in history.
- The browser holds terminal scrollback only in memory. **Clear screen** clears
  its visible scrollback, not data retained by terminal programs or other clients.
- This is private entry, **not credential isolation**: the agent still has the
  same filesystem permissions and can read saved credentials.
- Mobile buttons provide arrow keys (including application-cursor mode for TUIs),
  Esc, Tab, Ctrl+B/C/D/L, and Paste (requires browser
  clipboard permission). Pasting more than 16000 characters is rejected.

Credential changes may need a manual server restart to refresh the RPC model
catalog. Terminal pi model selection does not update the web's saved selection.

## Mail architecture and direction

Nookframe is a general-purpose virtual desktop, not an email application. Chat
stays neutral to specific capabilities: email workflows belong to the `mailctl`
CLI, with the mail skill teaching the agent how to use it. Nookframe is one host
for that CLI, not its required frontend. Keep mail operations, persistence, and
structured output in `mailctl`, usable by humans, other agents, and a possible
future standalone app. Do not add email-specific review cards or Send buttons
to chat. Any future UI-level action approvals should be capability-neutral.

The sending workflow is to prepare a persistent draft, inspect/revise it,
obtain explicit user approval in the conversation, and send that exact draft
version. Sending needs persistent outcome tracking and duplicate-send protection;
uncertain delivery must not trigger automatic retries. Conversational approval
is a workflow convention, not a security boundary against the shared shell.
Local versioned drafts and explicit Gmail API sending are implemented in `mailctl`.
See [mail sending and its limits](mail/README.md#explicit-gmail-sending).

## Calendar direction

Calendar is planned as an independent capability with both chat access and a
standalone agenda UI. The first target is read-only Google Calendar aggregation
across accounts. [calendarctl](calendar/README.md) provides private Google OAuth
connection, calendar discovery and explicit selection, a live read-only agenda,
and a chat skill. Opt-in single-event creation, editing, and deletion on owned
calendars require additional consent, per-calendar write enablement, and a
confirmed preview. Yearly series can be created, but series and instance edits/deletions and attendees are excluded. Background
sync, caching, and UI are not yet implemented. See the [calendar MVP design](docs/calendar-mvp.md) for boundaries
and delivery steps. Mail and Calendar can optionally use
[shared Google connections](google/README.md): one client setup, incremental
consent, and one credential set per account. Existing mail installations require
an explicit offline migration before enabling `GOOGLE_DIR`.

## Mail integration

The image includes `mailctl`, mbsync, notmuch, and a Gmail XOAUTH2 helper. A bundled
pi skill guides account connection through chat: a Google authorization link goes
to the user; the callback exchanges/stores credentials without exposing them in
chat. Enter the one-time Google web OAuth client configuration privately with
`mailctl oauth configure` in Terminal. Nothing connects or syncs by default.

To automate Gmail sync, configure a [scheduled command job](docs/command-jobs.md)
for `mailctl run-due ALIAS`. Mail retry and indexing policy stays in `mailctl`.
`mailctl index ALIAS` makes existing downloads searchable without contacting Google.
Search and read commands return bounded, explicitly untrusted email data with
freshness and partial-index markers. IMAP never sends remote flag updates,
remote deletes, or expunge. Sending is a separate explicit `mailctl send` operation.
Gmail mark-read/trash use immutable, version-approved `mailctl gmail-action` plans
with live preflight and read-back verification (no permanent-delete endpoint).
Gmail's OAuth scope is nevertheless broad, and the
shared agent filesystem is not a credential sandbox.

See [mail setup, Google consent requirements, limits, and trust model](mail/README.md).
The first account has completed real Google consent and begun IMAP downloading.
Its initial chat-driven sync timed out; use `mailctl sync ALIAS` in private Terminal
for future large first downloads, not raw mbsync. Terminal avoids the chat timeout
but not the wrapper's 15-minute download/5-minute indexing limits.
See the [known gaps and acceptance checklist](mail/README.md#known-gaps-and-acceptance-checklist)
for remaining liveness reconciliation, cancellation/progress work, and real-mail validation.
Mail content, credentials, and indexes persist in `/data/mail`; include that
location in your private backups. Review storage/staging capacity before
downloading a large Inbox.

## Rootless Podman

Podman is not required by the application itself. No Docker/Podman socket is mounted.

For a current, system-wide Podman on Ubuntu/Pop!_OS 24.04 amd64, review and run:

```bash
less scripts/setup-podman.sh
sudo bash scripts/setup-podman.sh
# Run these as your normal user, not root:
podman info
podman run --rm docker.io/library/alpine:latest echo "Podman works"
```

The script uses the **third-party Alvistack OBS repository**, not an official
Ubuntu or Podman package source. It checks the signing-key fingerprint, uses a
repository-specific `signed-by` keyring, and pins only an explicit list of
container packages; all other packages from that repository are blocked. It
previews the plan, rejects package removals, and asks for APT confirmation.
The key fingerprint is pinned from the publisher's HTTPS endpoint, not an
independent identity attestation. Signing-key rotation requires manual review.

### Configuration-package migration

Alvistack's `containers-common` can overlap Ubuntu's
`golang-github-containers-common` and `golang-github-containers-image` without
declaring the replacement. The setup script stops if either is installed. Back up
`/etc/containers` privately and review package ownership, reverse dependencies,
and the replacement order before migrating. An APT simulation may not detect
file collisions. Do not use `--force-overwrite`, `--force-depends`, or blindly
replace custom registry/signature policies.

Each host user needs separate, non-overlapping `/etc/subuid` and `/etc/subgid`
allocations. Rootless container storage is per-user. Verify `podman info` reports
rootless operation and storage locations owned by the intended user. If explicit
configuration is needed, use that user's home and runtime directories in
`~/.config/containers/storage.conf`; do not copy another user's paths. Check for
existing containers and images before changing storage locations. Do not delete
or re-own root storage to work around a rootless configuration problem.

APT configuration files created by the script:

- `/etc/apt/sources.list.d/alvistack-podman.sources`
- `/etc/apt/preferences.d/alvistack-podman`
- `/etc/apt/keyrings/alvistack-podman.gpg`

Canceling installation leaves this repository configured. Remove these three
files and run `sudo apt update` to disable it. This **does not downgrade installed
packages**: Alvistack uses version epoch `100:`, so reverting after installation
needs a separately reviewed, coordinated downgrade of the container packages.
Do not run `apt autoremove` or downgrade a live container stack blindly.

```bash
podman build -t localhost/nookframe:dev -f Containerfile .
podman volume create pi-workspace-files
podman volume create pi-workspace-data
podman secret create pi-workspace-token .local/access-token
```

Initialize the container's dedicated pi credentials interactively. The data
volume is the same one used by the server; select your model and use `/login`:

```bash
podman run --rm -it \
  -v pi-workspace-data:/data \
  --entrypoint /app/node_modules/.bin/pi \
  localhost/nookframe:dev
```

Run the web workspace:

```bash
podman run --name pi-workspace --rm \
  -p 127.0.0.1:3000:3000 \
  --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit=256 --memory=2g --cpus=2 --stop-timeout=20 \
  -v pi-workspace-files:/workspace \
  -v pi-workspace-data:/data \
  --secret pi-workspace-token,target=access-token,uid=1000,mode=0400 \
  -e ACCESS_TOKEN_FILE=/run/secrets/access-token \
  -e PUBLIC_ORIGIN=http://localhost:3000 \
  localhost/nookframe:dev
```

Use `podman stop pi-workspace` to shut down. Start the same command again to
restore the session and files. Named volumes are retained when the container is
removed. Multiple servers may share the profile, but concurrent access to the
same conversation is not coordinated, and an idle server can retain stale state.
See [thread ownership and multitasking](docs/session-concurrency.md).

[Scheduled command jobs](docs/command-jobs.md) use user-provided definitions and
can save output or send a notification. [Background agent jobs](docs/scheduled-jobs.md)
are separate and support manual read-only runs, history, cancellation, and
same-thread continuation.

Only `/workspace` and `/data` persist; bake additional installed software into
`Containerfile`.

The image uses Node.js 24 on Debian 13 (Trixie) for both build and runtime stages.
It includes development and homelab administration tools. Python 3 is
available as both `python3` and `python` (the same interpreter), with its standard
library and PyYAML; pip is not included. See
[development workstation setup](docs/development-workstation.md) for persistent
home configuration, credential risks, checkout tests, and CI-based image builds.
No credentials are baked into the image. All npm test entry points automatically
isolate the test environment and temporary home; use them rather than invoking
`tsx --test` directly inside a live pod. See the workstation guide for details.

The image runs as UID/GID 1000. Named volumes initialize from image directories;
existing bind mounts instead need ownership mapped for rootless Podman's user
namespace. Don't use `chmod 777` as a workaround.

## Configuration

| Variable | Default / purpose |
|---|---|
| `ACCESS_TOKEN_FILE` | Required; random access token, at least 32 characters |
| `PUBLIC_ORIGIN` | `http://localhost:3000`; canonical origin for OAuth callbacks and default allowed browser origin |
| `ALLOWED_ORIGINS` | Optional comma-separated additional browser origins for login/logout and chat/terminal WebSockets; `PUBLIC_ORIGIN` is always allowed |
| `HOST` | `127.0.0.1` locally; `0.0.0.0` in image |
| `PORT` | `3000` |
| `WORKSPACE_DIR` | `.local/workspace`; `/workspace` in image |
| `PI_CODING_AGENT_DIR` | `.local/agent`; `/data/agent` in image |
| `NOOKFRAME_PI_EXTENSIONS` | Optional JSON array of explicitly loaded Pi extensions; defaults to `[]` |
| `NOOKFRAME_PROMPT_EXAMPLES` | Optional JSON array of new-thread prompt examples; defaults to the hello.txt example; `[]` hides examples |
| `STATE_DIR` | `.local/state`; `/data/state` in image |
| `MAIL_DIR` | Sibling `mail` directory beside `STATE_DIR`; `/data/mail` in image |
| `AGENT_PROVIDER`, `AGENT_MODEL` | Optional paired override: provider plus exact model ID; locks the web selector |

New-thread examples are operator-authored plain text, not automatic skill discovery.
For example, set `NOOKFRAME_PROMPT_EXAMPLES='["Summarize my unread mail.","What is on my calendar today?","Generate an image of a cozy reading corner."]'`.
Up to 8 non-empty strings of 500 characters each are accepted; invalid configuration
fails startup without echoing its contents. Restart after changing the setting.
Examples only appear in empty threads. Clicking one fills and focuses the composer
without sending, and never replaces an existing draft or attached photos. They do
not enable skills or grant permissions; choose examples supported by your instance.

Use an HTTPS reverse proxy with WebSocket upgrade support before remote access.
`ALLOWED_ORIGINS` is an Origin-header security allowlist, not CORS configuration.
For example, set `PUBLIC_ORIGIN=https://app.example.com` and
`ALLOWED_ORIGINS=https://fallback.example.com` to serve both hostnames. Entries
must be HTTP(S) origins using the same scheme as `PUBLIC_ORIGIN`, without paths,
credentials, queries, fragments, or wildcards. Invalid entries fail startup.
Cookies remain host-only: log in separately on each hostname. OAuth callbacks
still use `PUBLIC_ORIGIN`; start OAuth setup on the main URL, not the fallback.
This does not synchronize conversation state across instances.

Set `PUBLIC_ORIGIN` to the exact HTTPS origin and persist workspace and application
data. For Kubernetes, use one replica with `Recreate`, disable automounted service
account credentials, and provision the access token through a private secret
management system. Keep cluster manifests and operational runbooks outside this
repository; the application does not apply cluster resources.

### Explicit Pi extensions and MCP

Deployments can opt in to trusted extensions for web chat:

```sh
NOOKFRAME_PI_EXTENSIONS='["builtin:mcp"]'
```

Nookframe always loads its bundled ephemeral client-context extension, keeps
`--no-extensions`, and adds one `--extension` argument per configured entry;
configured/discovered extensions remain disabled. Entries may be Pi built-in names
or extension file/directory paths. Prefer absolute paths for mounted extensions;
relative paths resolve from `WORKSPACE_DIR`. Empty or whitespace-padded entries,
control characters, CLI flags, and invalid JSON fail startup without echoing the
configuration. An unset variable or `[]` preserves the default behavior.

For MCP, mount a deployment-managed `mcp.json` at
`$PI_CODING_AGENT_DIR/mcp.json` (`/data/agent/mcp.json` in the image). Keep server
URLs and tool exposure there, and supply credentials through deployment secrets;
Pi supports environment references such as `${HA_MCP_BEARER_TOKEN}` in headers.
Use `direct` exposure for a small tool set. For `codemode` or `deferred` exposure,
also explicitly load `builtin:codemode` or `builtin:tool-search`, respectively.
Restart the Nookframe process after configuration changes. Integration manifests
and credentials belong in the deployment repository, not this application.

Extensions execute with the agent's permissions. Tool exposure is not a security
boundary against shell access. Web chat does not support extension dialogs or
slash commands; choose extensions that work without interactive UI. The existing
`--no-approve` flag ignores project-local trust-gated resources; it is not a
per-tool action approval mechanism. This variable does not configure independent
Pi sessions launched in the terminal.

## Behavior and scope

- Independent web threads with normal read/bash/edit/write tools; separate agents
  allow concurrent conversations. Tabs on the same thread deliberately share it.
- Pi's JSONL session is authoritative; the bridge only keeps a bounded live view.
- Reconnects receive a replacement snapshot, including current streaming text
  and tool activity. Commands are **never automatically retried** after disconnect.
- The UI displays the last 200 messages on the active branch. Long content is
  truncated for display; the underlying session retains normal pi output.
- Stop clears the queue before aborting. Cancellation does not undo shell effects.
- A disk marker warns about interrupted runs after restart. It is not a job queue
  or checkpoint engine. Partial model output may be lost on process termination.
- Pi defers writing a brand-new session until the first assistant message. A crash
  before that point can leave no transcript; the interruption warning still works.
- An RPC failure makes that thread unavailable; inspect/restart rather than silently
  resubmitting possibly accepted work. Other threads and `/healthz` stay available.
- The **Model** selector in **Chat → Thread** uses pi's available model catalog. Changes are allowed
  only while idle, applied through RPC, and atomically saved in
  `workspace-sessions/.nookframe/<thread-filename-hash>/model.json`. The active model is
  shown in the header and shared only by tabs viewing that thread. Switching does not send a
  model request or clear conversation history.
- Model precedence: paired `AGENT_PROVIDER` + `AGENT_MODEL` environment override →
  saved thread choice → legacy `$STATE_DIR/model.json` → pi's saved default. With no configured choice/default, pi
  uses its normal startup/session selection. Exact configured IDs are validated;
  an unavailable saved choice fails thread opening rather than silently using another
  model. Provider authentication still uses the pi CLI; restart after changing
  credentials to refresh the available catalog.
- Environment overrides lock the selector and are labeled in the UI. Remove both
  variables and recreate the container to enable web selection. An override does
  not replace an existing saved web preference. To reset a stale preference, stop
  the server and back up/remove the affected thread's `model.json` (or the legacy
  `$STATE_DIR/model.json` fallback), then restart.
- Extension discovery is disabled; deployments can explicitly opt in with
  `NOOKFRAME_PI_EXTENSIONS`. Project-local trust-gated resources are ignored.
  The bundled mail skill is explicitly loaded despite those restrictions.
  In web chat, slash commands, extension dialogs, uploads, in-session branching,
  steering/follow-up controls, and file browsing are intentionally deferred.
  Interactive terminal pi is independent and uses its normal CLI behavior.
- Plain text rendering only: model output and tool results are never injected as HTML.

## Trust model

**The web token grants shell-equivalent access inside this container.** Pi can read
its credentials, alter its workspace, and make outbound network requests. A
non-root container limits host exposure but does not isolate credentials from the
agent. Prompt instructions or future approval cards cannot prevent shell bypass.
Do not mount host home directories, SSH keys, container sockets, or kubeconfigs.
Do not expose this MVP publicly. It is not a multi-user system.

Emails/web pages/files can contain malicious instructions. Only add sensitive
integrations after deciding what credentials and network access this workspace
should have. Hosted model providers receive the content sent to them. Protect
both volumes and backups: sessions can contain sensitive text and `/data/agent`
contains provider credentials. The token file is likewise readable by the agent
under this deliberately single-user trust model.

## CI and container publishing

`.github/workflows/ci.yml` runs on pull requests, pushes to `main`, and manual
workflow dispatch. By default only the Node 24 type checks, application build,
and tests run. To build the optional `linux/amd64` container image, select
**Run workflow** and enable `build_image`. After the quality checks pass, CI
builds from `Containerfile` and runs both offline container smoke tests. Actions are
commit-pinned, all checkouts disable persisted credentials, and PR builds have
read-only repository permissions with no package access. PR runs never log in
to GHCR or publish images.

Only manual image builds on `main` publish the tested image, without rebuilding, to
`ghcr.io/bebaek/nookframe:<full-commit-sha>`. A separate clean runner pulls its
registry digest and repeats both smoke tests with read-only package access.
A separate promotion job checks the current remote `main` SHA immediately before
updating the `main` tag; rerunning an older commit skips promotion.
The workflow summary includes the deployment-ready reference:

```text
ghcr.io/bebaek/nookframe:<full-commit-sha>@sha256:<registry-digest>
```

Use that digest-pinned reference for deployments, not the moving `main` tag.
Commit tags identify source revisions but can be replaced by rerunning a build;
the digest identifies the exact tested artifact. If verification fails, the
commit tag remains available for diagnosis but `main` is not promoted.

Publishing uses the repository's `GITHUB_TOKEN` with `packages: write` restricted
to main-only publish/promote jobs, which never check out or execute repository
code. The read-only build job transfers the exact tested image via a seven-day
workflow artifact; publishing loads it without rebuilding. A stable artifact name
supports retries of failed publishing jobs within that retention window (rerun
all jobs after expiry). No registry PAT or production credentials are needed in CI. The GHCR package
should remain private and linked to this repository (the image source label
provides the link). If the package already exists, verify that this repository
has Actions access. Do not delete digests used by deployments or rollback images.
GitHub Actions cache is used for build layers, with no PR registry-cache writes.
Docker's `.dockerignore` excludes local credentials, `.local`, and build output.

Buildx provenance metadata, image provenance attestations, and Docker build
summary/record exports are disabled: they can include GitHub push-event account
emails even when every commit uses a noreply author address. This deliberately
trades provenance detail for privacy. Source/revision image labels, registry
digests, and the smoke-test gates remain enabled. Avoid dumping GitHub event
payloads or enabling debug output in public CI; audit logs again after action
upgrades. These settings do not remove previously uploaded logs or artifacts.

For Docker-based local smoke tests, set `CONTAINER_RUNTIME=docker` alongside
`TEST_IMAGE`; the default remains Podman. Install Playwright Chromium first.
Both tests use disposable fixtures rather than production mail/model credentials.

This workflow **does not deploy**. Deployment is a separate operator action using
the verified image digest. Private packages require registry pull credentials;
choose the appropriate pull policy and retain any images needed for rollback.

## Validation

```bash
npm run check
npm run build
npm test
npm run test:rpc
# Install a Playwright browser once, or supply your existing Chrome executable:
npx playwright install chromium
npm run test:browser
# Alternative: BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome npm run test:browser
npm audit
# Build the image first, then test it with disposable scratch mounts and no credentials:
TEST_IMAGE=localhost/nookframe:dev BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome npm run test:container
TEST_IMAGE=localhost/nookframe:dev npm run test:mail-container
```

Unit/integration tests cover token/origin validation, reconnects during an active
run, concurrent-run rejection, stream reconstruction, stop, and interruption
markers. The RPC smoke test runs the actual pinned pi CLI, executes a harmless
shell command to write a file, and verifies restoration after replacing the pi
process. It seeds a synthetic assistant turn to enable session persistence and
makes **no model/API calls**. The browser smoke test uses a fake agent and exercises
a 390×844 mobile viewport, model selection, sending, draft acknowledgement,
reload/reconnect while working, and stop. Model tests cover persistence across
controllers, precedence, environment locking, concurrent-operation rejection,
unavailable choices, RPC failures, and persistence failures; its screenshot goes to ignored `.local/mobile-smoke.png`.
Terminal tests cover authentication/origin rejection, shell state across reconnects,
resize validation, exit/restart, and separation from chat snapshots. The browser
smoke also runs a real Bash PTY and offline pi TUI at phone size; its screenshot is
`.local/terminal-mobile-smoke.png`. No real provider credentials are used in tests.
Run container smoke tests and verify persistence before production rollout.
Thread tests cover legacy migration, empty-thread persistence, separate histories,
model precedence, unsafe paths, concurrent switches, stale clients, and failed
switch/save recovery. The real RPC smoke restarts into an empty selected thread;
the two-browser mobile test exercises shared selection and isolated drafts. Its
screenshot is `.local/threads-mobile-smoke.png`.
Browser-auth tests cover cookie flags, no JavaScript/localStorage credential access,
page reload and server replacement without another login, cross-tab sign-out,
persisted revocation, expiry, access-token rotation, CSRF rejection, and failed
session-store writes.
Mail tests cover state/PKCE, callback privacy, credential permissions, masked TTY
entry, refresh and revoked grants, scope checks, account identity, safe status,
locks, and bounded untrusted message projection. The offline mail-container test
runs real TLS/XOAUTH2 mbsync against a disposable IMAP server, rejects write commands,
checks BODY.PEEK, and verifies real notmuch searches/read output with duplicate
messages and independent unread state across two accounts. No Gmail access occurs.
