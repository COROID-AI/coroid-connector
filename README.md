# CoRoid connector

The CoRoid connector lets the coding agents on your own machine (Codex,
Claude Code, OpenCode, Cursor, Antigravity) do work [CoRoid](https://coroid.ai) assigns to them,
on your own subscription. The agent does a role's reasoning on your machine;
CoRoid gives it that role's tools and keeps the rest of the workflow: the
task, the checks, the record of what happened.

This repository is the connector's complete source. Every release is built
from a tagged commit here by GitHub Actions, attested, and published to npm
with provenance, so you can check that what you install is what this source
builds. Nothing here is a copy of anything you cannot read.

## How it works

```mermaid
flowchart LR
  subgraph machine["Your machine"]
    C["coroid-connector"]
    A["Coding agent<br/>Codex · Claude Code · OpenCode · Cursor · Antigravity"]
    C -- "starts it in an empty temporary directory,<br/>its own tools switched off" --> A
  end
  subgraph coroid["CoRoid · api.coroid.ai"]
    O["Orchestrator"]
    T["The role's tools,<br/>in the task's cloud sandbox"]
  end
  P[("The agent's provider<br/>OpenAI · Anthropic · Google · Cursor · OpenRouter")]
  C -- "HTTPS, outbound: asks for work,<br/>reports what the agent says" --> O
  A -- "HTTPS, outbound: tool calls,<br/>with a token for this turn only" --> T
  A -- "HTTPS, outbound: model requests,<br/>under your own sign-in" --> P
```

- **Outbound only.** The connector opens no port, except for a moment on
  `127.0.0.1` while you sign in. It asks CoRoid for work over HTTPS; a request
  is held for up to 25 seconds and then asked again, which is also how CoRoid
  knows the machine is connected.
- **Your code stays in CoRoid.** The repository is never copied to your
  machine. The agent's tools (read a file, run the tests, apply a change) run
  in the task's sandbox in CoRoid; what reaches your machine is what those
  tools return, such as the contents of a file the agent reads or the output
  of a test run.
- **The agent's own tools are off.** Each agent is started with its own switch
  for this (below), and the connector refuses any permission request that is
  not a call to CoRoid's tools for the turn.
- **Your sign-in to the agent stays yours.** The agent signs in to its
  provider as it does without CoRoid. CoRoid never sees that sign-in, and the
  model usage is on your plan.
- **Your plan's terms are yours to check.** Whether a provider's terms allow
  using your plan through another product, and for which work, differs between
  providers and plans and can change. Read the terms of your plan, and ask the
  provider when they do not settle it.

### A turn, step by step

```mermaid
sequenceDiagram
  autonumber
  participant C as coroid-connector
  participant O as CoRoid orchestrator
  participant A as Coding agent
  participant T as CoRoid tools (cloud sandbox)
  participant P as Agent's provider
  C->>O: Any work for me? (held up to 25 s)
  O-->>C: A turn: role prompt, first message,<br/>tools URL and a one-turn token, time limit, model
  C->>A: Start in a new empty directory, own tools off,<br/>one MCP server: the tools URL
  C->>A: Role prompt and first message
  loop Until the role's final tool succeeds
    A->>P: Model request (your sign-in)
    P-->>A: Answer
    A->>T: Tool call (one-turn token)
    T-->>A: Tool result
    C->>O: What the agent said (every 3 s)
    O-->>C: Go on, say this, or end
  end
  C->>A: Stop
  C->>C: Remove the directory. The token is dead.
```

A turn is offered when a role of your organization's AI profile is assigned to
an agent and a member's machine with that agent is connected: the machine of
whoever started the task first, then its creator's, then the one heard from
last. This holds for work CoRoid starts on its own too, such as a Security fix.
Otherwise the role runs on the cloud model the profile names for it.

A machine that sleeps loses the turns it runs, and their roles go on on that
cloud model. So while agents work, and for 15 minutes after the last turn, the
connector keeps the machine awake (`caffeinate` on macOS, `systemd-inhibit` on
Linux). A closed laptop lid still puts the machine to sleep. Pass
`--allow-sleep` to let it sleep anyway.

## Install

```sh
brew install coroid-ai/tap/coroid-connector      # macOS and Linux
npm install --global @coroid/connector           # anywhere with Node 20 or newer
```

Then add the agents you use, and start it:

```sh
coroid-connector add codex      # or: add claude. OpenCode, Cursor, and Antigravity (agy) need no adding.
                                # Codex then signs in for the connector (--no-browser: a device code)
coroid-connector                # signs in once, in your browser, then opens the live terminal UI
coroid-connector doctor         # checks runtime, API reachability, auth, and all coding tools
```

While running in an interactive terminal, the connector displays live connection status, detected coding tools, parallel active work slots (up to 4 by default, configurable via `--concurrency 1..8`), token statistics, and a timestamped activity log. Navigate the action bar and Control Menu with arrow keys, `Enter`, `Tab`, and `Esc` (or press `c` check, `v` basic/verbose, `p` pause/resume, `1`–`5` views, `q` quit), or pass `--plain` / `--json` for headless use.

The activity log follows new entries until you scroll up. Use the arrow keys,
`Page Up` / `Page Down`, or the mouse wheel to read earlier entries. `Home`
jumps to the oldest entry and `End` resumes following the latest. Basic and
Verbose each retain their latest 5,000 entries for the session. For a history
that survives a restart, use `--log-file <path>`.

`add` installs the agent's ACP adapter, which brings its own copy of the agent
(about 350 MB), into `~/.coroid/connector/agents`. It installs exactly the
packages the release's lockfile names (`src/adapters/<agent>/package-lock.json`,
every package pinned by version and SHA-512) with `npm ci --ignore-scripts`.
Nothing is downloaded when the connector runs.

After upgrading from a version before 0.7.2, run `coroid-connector add codex`
or `coroid-connector add claude` for each agent you use, then restart the
connector. This release uses Codex ACP 2.14.1 and Claude ACP 0.113.0.
The Claude adapter requires Node 22 or newer.

Codex runs CoRoid's turns in a home of the connector's own,
`~/.coroid/connector/codex`, never in your `~/.codex`: none of your plugins,
apps, hooks, MCP servers or settings reach a turn, and your own Codex is left
as it is. `coroid-connector add codex` signs Codex in there once, in your
browser (with `--no-browser`, by a device code). Run without a terminal (a
script, CI), it adds the adapter and leaves the sign-in for later. After
upgrading from a version before 0.9.4, run it once in a terminal, then
restart the connector.

### Your organization's own CoRoid

If your organization runs its own CoRoid, start the connector with its
address. Your CoRoid shows the command under **Settings → Connections → Your
machines**:

```sh
coroid-connector --api https://api.coroid.example.com
```

The connector keeps that address once you are signed in there. `status`,
`doctor`, `logout`, and later starts without `--api` use it. Another `--api`
replaces it (`--api https://api.coroid.ai` returns to CoRoid's cloud). An
organization can also set `COROID_API` on its machines. That variable is
used when no `--api` is given, and is never kept.

Before it signs in, the connector checks that the address is a CoRoid that
takes it, and says what is wrong if not:

- the address is not CoRoid's API (a portal's, for example);
- CoRoid names another address for itself;
- local agents are not turned on there.

It also says what to do when it gets no answer:

- a certificate this machine does not trust: set `NODE_EXTRA_CA_CERTS` to your
  organization's certificate authority file;
- a name that is not found;
- a network that needs a proxy: set `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`.

`coroid-connector doctor` shows the same check, and where the address came from.

## Verify a release

Each release on GitHub carries the published package, the connector file, a
CycloneDX bill of materials and `SHA256SUMS`, and is attested by the workflow
that built it:

```sh
# npm's registry signature and provenance
mkdir check && cd check && npm init -y
npm install @coroid/connector@<version>
npm audit signatures

# the attestation: it names the commit and the workflow run that built the file
gh release download v<version> --repo COROID-AI/coroid-connector
gh attestation verify coroid-connector-<version>.tgz --repo COROID-AI/coroid-connector \
  --signer-workflow COROID-AI/coroid-connector/.github/workflows/release.yml

# the file, built yourself from the tag: the same bytes as its line in SHA256SUMS
git checkout v<version> && npm ci && npm run build
shasum -a 256 dist/coroid-connector.mjs
```

## What the connector does and does not do

It does:

- sign in with OAuth 2.1 and PKCE in your browser, for one scope
  (`connector.turns`) at your CoRoid's `/connector` (`https://api.coroid.ai/connector`
  in CoRoid's cloud). The access token
  lasts 15 minutes; the refresh token 30 days and is replaced at every use.
  Disconnecting the machine in CoRoid revokes them. They are kept in the
  macOS keychain, or the Secret Service of a Linux desktop session; only where
  there is neither, in a file only you can read. They are handed to those
  tools on standard input, never on a command line. `coroid-connector status`
  says where yours are;
- tell CoRoid, with its first request, the machine's name (its host name, or
  `--name`), the operating system, its own version, and each agent's version,
  state and the models it offers;
- start an agent for a turn, relay what it says, answer its permission
  requests (yes only to CoRoid's tools for that turn), and stop it.

It does not:

- read or send your files, run a command of its own, or let the agent use its
  shell, editor, web search, MCP servers or connectors. The only files it reads
  that are not its own are Cursor's settings (`~/.cursor/cli-config.json`), for
  the two values that decide whether it may use Cursor, and Codex's system
  configuration (`/etc/codex/config.toml` and
  `/etc/codex/managed_config.toml`), for the names of the MCP servers it
  switches off; nothing of them is sent;
- open a port others can reach, or take instructions from anyone but CoRoid
  over the connection it opened;
- download anything when it runs.

### Each agent's own tools, switched off

| Agent       | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Its own home, `~/.coroid/connector/codex` (`CODEX_HOME`), whose `config.toml` the connector writes: apps, plugins, remote plugins, hooks, shell snapshots, the shell, multi-agent, image, browser, computer-use, memories and tool suggestions off when Codex starts (Codex 0.177 keeps unified exec on whatever its configuration says), web search disabled. `CODEX_CONFIG`: the same features off for the session. Every MCP server of Codex's system configuration (`/etc/codex/config.toml`, `/etc/codex/managed_config.toml`) disabled in both, checked again once the session is open; session mode `read-only`. Not used while one of those files is not TOML, names servers anywhere but in its top-level `mcp_servers` table, or cannot be read |
| Claude Code | Session options: no tools of its own, no MCP configuration but the turn's, none of your settings, no session transcript; mode `default`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OpenCode    | An `opencode.jsonc` in the turn's directory that denies every action except the tools of the turn's MCP server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Cursor      | A `.cursor/cli.json` in the turn's directory that denies its shell, reads, writes and web fetches on every path and allows the tools of the turn's MCP server; its web fetch, web search and browser ask first and are refused. Used only while Cursor's own settings ask first (its approval mode is `allowlist` and web searches are not accepted automatically); the connector reads those two settings, on the machine only                                                                                                                                                                                                                                                                                                                           |
| Antigravity | Starts `agy acp` with `--include-default-customizations=false` and a temporary isolated `--cli_dir_name` holding a strict `settings.json` (`toolPermission: "strict"`, `allowNonWorkspaceAccess: false`, `permissions.deny` blocking `read_file(*)`, `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)`), session mode `default`; the temporary CLI settings directory is removed when the turn ends                                                                                                                                                                                                                                                                                                                       |

A switch belongs to the versions it was tried on: the connector uses only the
adapter versions its lockfiles pin, and an agent on another version is shown
and not used.

### What stays on your machine

The connector removes each turn's directory. What an agent keeps in its own
storage depends on the agent:

| Agent       | What it keeps of a turn                                                           |
| ----------- | --------------------------------------------------------------------------------- |
| Claude Code | No transcript                                                                     |
| Codex       | A transcript in `~/.coroid/connector/codex/sessions`, including the files it read |
| OpenCode    | Its session in its own database under `~/.local/share/opencode`                   |
| Cursor      | Its session in its own database under `~/.cursor/acp-sessions`                    |
| Antigravity | Its session in its own database under `~/.gemini/antigravity-cli`                 |

The connector's own state is in `~/.coroid/connector` (readable only by you):
the sign-in (its tokens in the credential store, where there is one), the
CoRoid address it was last started with (`server.json`), the added
adapters, and Codex's own home (`codex`: its sign-in for the connector, its
configuration and its transcripts).

## Security

See [SECURITY.md](./SECURITY.md) to report a vulnerability.

## Development

The connector is developed in CoRoid's main repository, where it is tested
against CoRoid's own server code, and exported here for every release. Issues
and pull requests are welcome here; a change that is accepted goes in through
the main repository and comes back with the next export. Comments that name a
plan ("Plan 47 Phase 4", "Plan 48a") point to CoRoid's internal design
records; each says in place what it decided.

```sh
npm ci
npm test
npm run build      # dist/coroid-connector.mjs
```

## License

Apache License 2.0. Copyright 2026 CoNeuroid AB. See [LICENSE](./LICENSE) and
[NOTICE](./NOTICE).
