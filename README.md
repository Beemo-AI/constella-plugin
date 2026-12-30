# Constella memory for coding agents

One memory for all your AI coding tools.

- Decisions, rules and lessons you save in one tool (Claude Code, Codex, Cursor, others) come back in all the others.
- When a session starts, the AI sees the rules, the decisions for the repo you are in, and this session's own handoff (or a pick list of recent personal handoffs on a new session, without auto-loading another session's work).
- Before the AI edits a folder for the first time, it sees what was saved about that folder.
- When you stop or switch tools, the AI saves a personal per-session handoff (goal, done, next, open questions), so you can explicitly resume it in another tool while keeping each session's summary separate.
- It all lives in your Constella account, so you can see and change it in the Constella app.

The repo is `Beemo-AI/constella-plugin` on GitHub. You can install from there, or from a clone on your machine with the local folder path.

## What is in here

| Part | What it does |
|---|---|
| `claude-code/mcp.json` | Connects the `constella` MCP server (`memory_recall`, `memory_add` and more). It is not at the repo root on purpose: there, Claude Code would also load it as this folder's own project server. |
| `hooks/hooks.json` + `scripts/constella-hook.mjs` | Loads memory at session start and before edits. Keeps decisions through compaction. |
| `skills/memory` | Tells the AI when to read memory, what to save, and how to hand off. |
| `skills/init` | `/constella:init`: checks the setup (in Codex it walks you through it), then seeds memory from the repo's docs. You pick what is kept. |
| `skills/handoff` | `/constella:handoff`: saves a handoff now. |
| `skills/team` | `/constella:team`: creates teams, invites teammates, joins teams, and links repos (`.constella.json`). |
| `scripts/constella.mjs` | A tiny command line tool: `setup` (one-step install), `doctor`, and memory commands for shells and cloud agents. |
| `scripts/mcp-headers.mjs` | Hands the saved key to Claude Code's MCP connection, so there is no second sign-in. |
| `AGENTS.snippet.md` | The same rules as a block to paste into `AGENTS.md`, for tools without skills. |
| `codex/`, `cursor/`, `opencode/` | Setup for Codex and Cursor, plus the OpenCode v2 plugin (`@opencode/plugin`). |

No dependencies. It needs Node 18 or newer. The command line tool is the npm package [`constella`](https://www.npmjs.com/package/constella).

## Set up in one step

Paste this into Claude Code or Codex:

```text
Set up Constella memory for my coding agents. Run this command and wait for it to finish
(give it two minutes; it needs the network and writes to my home folder, so ask me if you need permission):

  npx -y constella@latest setup

It opens my browser so I can sign in to Constella. If it says it is still waiting for me, tell me to
finish in the browser, then run the same command again. At the end, tell me the steps it says only I can do.
Never print my API key.
```

Or type this yourself in a terminal. That is the whole install:

```sh
npx constella
```

With nothing after it, it starts the guided setup below. npx checks for the newest version each time, so there is nothing to update. (An AI agent should run `npx -y constella@latest setup`, as in the prompt above: `-y` skips npx's "Ok to proceed?" question, and `setup` is needed because an agent has no keyboard for the guided screens.)

What it does:

1. **Signs you in once**, in your browser, on Constella's own sign-in page (Google, an emailed code, or your password). New here? The same step makes your account. The page says it will hand your API key to this computer; you press **Allow**.
2. **Saves your key** in `~/.constella/credentials.json`, readable only by you. The hooks and the plugin's MCP server read it from there, so there is no second sign-in and nothing to add to your shell profile.
3. **Sets up every AI tool it finds:** the plugin in Claude Code, the plugin and the server entry in Codex, the server entry in Cursor, and the v2 plugin in OpenCode.
4. **Tells you what only you can do.** For Codex that is trusting the hooks (`/hooks`).

**Two looks, same work.** Run it yourself in a terminal and it is a short guided flow: pick which agents to connect, sign in in your browser, watch each one connect, and (when your Constella server can read files) optionally load existing files. Run by an AI agent, in CI, with `--plain`, or on Node older than 20.12, it prints plain `ok` / `FAIL` lines with the same exit codes as before (0 done, 1 something failed, 3 still waiting for the sign-in).

**Start with existing files.** Setup can load one or more text files (`.md`, `.mdx`, `.txt` — separate multiple paths with commas): they go into your Constella Library and are read into memories your coding agents can recall. Files that look like secrets (`.env`, keys) are refused. Later, or for more files:

```sh
npx -y constella@latest import ./docs/decisions.md ./CLAUDE.md
```

A file inside a git repo is pinned to that repo. Importing the same file again updates its memories: new ones are added, ones no longer in the file are removed, and anything an agent or you changed since is left alone.

It is safe to run again: it repairs and updates. Good to know:

- No browser on this machine (SSH, a cloud box)? Make a key in the Constella app (**Settings > Developer**) and run `CONSTELLA_API_KEY=csk_... npx -y constella@latest setup`.
- `--only claude,codex` sets up just those tools. `--no-open` prints the sign-in link instead of opening it.
- `--file <path>` brings that file in during setup (no question asked). `--join <invite>` joins a team. `--wait <seconds>` caps the wait for the sign-in (guided: 600, plain: 100).
- `npx -y constella@latest logout` forgets the saved key. `doctor` checks the setup.
- Codex keeps the key inside `~/.codex/config.toml` and Cursor inside `~/.cursor/mcp.json` (both are files only you can read). Claude Code's settings never hold it.
- **Claude Code updates the plugin by itself.** Setup turns on auto-update for the `constella` marketplace (`"autoUpdate": true` in `~/.claude/settings.json`). A few minutes into a session Claude Code fetches the newest version; it loads in your next session, or now with `/reload-plugins`. To turn it off, set that value to `false`; setup keeps your choice.

## Install by hand

### Claude Code

```sh
claude plugin marketplace add Beemo-AI/constella-plugin
claude plugin install constella@constella
```

Or in one line (Claude Code 2.1.292 or newer): `claude plugin install constella --marketplace Beemo-AI/constella-plugin`.
Inside a session: `/plugin install constella --marketplace Beemo-AI/constella-plugin`.

From this folder on your machine: `claude plugin marketplace add /path/to/constella-plugin`, then `claude plugin install constella@constella`. To try it for one session only: `claude --plugin-dir /path/to/constella-plugin`.

The first time the AI uses a Constella tool, Claude Code opens the browser to sign in to Constella.

If you already added Constella as an MCP server yourself (or as a claude.ai connector), Claude Code keeps yours and skips the plugin's copy of the same server. The hooks and skills still work.

### Codex

```sh
codex plugin marketplace add Beemo-AI/constella-plugin
codex plugin add constella@constella
codex mcp login constella
```

Then two things only you can do:

- **Trust the hooks.** Codex does not run a hook until you say it is safe. Type `/hooks` in the Codex CLI and trust the Constella hooks (desktop app: **Review hooks**, or **Settings > Hooks**). Do it again after a plugin update.
- **Set the key**, so the hooks can load memory by themselves: `export CONSTELLA_API_KEY="csk_..."` in your shell profile.

Or let the AI walk you through it: start Codex in your repo and run the `constella:init` skill.

Want Codex to stop asking for permission? `codex --approve-for-me` is the middle way. `codex --dangerously-bypass-approvals-and-sandbox` (short `--yolo`, **Full access** in the desktop app) is the same idea as Claude Code's `--dangerously-skip-permissions`: Codex can then run any command and change any file without asking. Full access does not trust hooks for you.

All steps, a "check it works" test, a fix list, and a way without the plugin: [codex/README.md](codex/README.md).

### Cursor

Add the server to `~/.cursor/mcp.json` and copy the skills to `~/.cursor/skills/`. Details: [cursor/README.md](cursor/README.md).

### Any other agent

Skills, with the `skills` tool (needs Node 22.20 or newer; not run here):

```sh
npx skills add Beemo-AI/constella-plugin                    # pick agents when asked
npx skills add Beemo-AI/constella-plugin -a claude-code -g  # one agent, for every project
```

MCP server, with the `add-mcp` tool (not run here):

```sh
npx add-mcp https://api.constella.app/mcp -n constella
```

No skills in your tool? Paste [AGENTS.snippet.md](AGENTS.snippet.md) into the repo's `AGENTS.md`.

## The key: optional, but better

Without a key, it works. The tools sign in through the browser. The AI reads memory when the `memory` skill tells it to.

With a key, it is better. The hooks load memory for the repo by themselves at session start and before edits, so the AI never forgets to look.

`constella setup` (above) fetches and saves the key for you. A key is looked for in this order: the plugin option, then `CONSTELLA_API_KEY`, then the file setup saved. The saved key is only ever sent to the server it was saved for.

To do it by hand instead, get a key in the Constella desktop app: **Settings > Developer**. Then give it to the plugin:

- Claude Code: `/plugin configure constella@constella` in a session (it is stored in your system's secure store, not in a settings file). Or from a shell: `claude plugin configure constella@constella --values-stdin < values.json`, where `values.json` holds `{"api_key": "csk_..."}`. Delete that file afterwards.
- Codex, Cursor, scripts and cloud agents: set the environment variable `CONSTELLA_API_KEY`.

The plugin also has a `save_to` setting. It says where new memories go. `me` (your own memory) is the default.

## What leaves your machine

The hooks send only these to `api.constella.app`, over HTTPS:

- the repo name (`owner/name` from the `origin` remote, with any login or token in the URL removed; or the folder name when there is no remote)
- the paths of files the AI is about to edit, relative to the repo (`src/api/users.ts`)

A session started outside any git repo sends no repo name at all. An edit in another repo sends that repo's name and the file's path inside it. The list of repos on this machine (below) never leaves it.

The AI also sends the memories it chooses to save, with `memory_add`.

`constella setup` also sends the email you use for Claude Code (read from `~/.claude.json`) to Constella's sign-in page, only to fill in the email box. Pass `--email ""` to leave it out.

The startup and file hooks do not upload the transcript. The key goes only in the Authorization header.

### Claude Code sessions in the cloud

A Claude Code session that runs in the cloud (started at claude.ai/code or with `claude --cloud`) and works in a git repo is listed in Constella. For the list, the plugin sends:

- the session's id, its name if it has one, the repo name and the branch

Nothing of the conversation leaves the session until you press **Sync to Library** on it in Constella, or put it on a canvas. From then on the plugin sends:

- your messages, with their pictures (up to 5 MB each)
- each tool Claude used, with its input and its result (the first 100,000 characters)
- Claude's reply at the end of each turn, and whether the turn was stopped or failed

The turns before you pressed Sync are kept in the session's own machine, so they are sent too. They are deleted there once Constella has saved them, or when you remove the session or turn the connection off. Common key and password patterns are blanked out before a line is written, but a pattern can miss one. Claude's thinking and the steps inside helper agents are never sent.

A session on your own computer sends none of this, and neither does any other AI tool.

To sign a cloud session in, save your key once as a network secret of the cloud environment your sessions use: at claude.ai/code, edit the environment, open **Network secrets**, press **Add secret**, and put `api.constella.app` under **Allowed websites** and your key as the header's **Value**. On some Team and Enterprise plans the form is shorter: the same two go under **Host** and **Token**. Claude's proxy adds the key to a request after it has left the session, so neither Claude nor the plugin ever sees it, and the secret also lets the session reach Constella. Without it nothing arrives in Constella, and the conversation waits in the session's machine.

## Save a conversation manually

In an active Claude Code session, run `/constella:generate-memory`. In Codex, invoke `$constella:generate-memory` or select the generate-memory skill as a standalone request. The command sends earlier visible user and assistant text from the current local transcript as a personal snapshot. System messages, hidden reasoning and raw tool calls are excluded. Any code or sensitive information in ordinary chat text can still be included. Common credential patterns stop upload, but detection is incomplete. Avoid saving sensitive conversations.

The skill runs `constella generate-memory` with one `--repo owner/name` per confirmed repository. A remote target is fine. No repository is inferred from the current directory for uploads. You need a personal key, a supported local session log, and access to the new memory engine. The command stops if it cannot verify the session and invocation.

To share that snapshot, give the share-memory skill the specific episode UUID and team ID, or run `constella share-memory --id EPISODE_UUID --team TEAM_ID`. This gives that team access to the captured conversation. Append `--revoke` to revoke access. Future messages require another snapshot. The separate OpenCode platform integration keeps its own upload settings.

## What is stored where

- **In your Constella account:** the memories (rules, decisions, lessons, facts, handoffs). Each one records which AI tool saved it. You can see, change and delete them in Constella.
- **On this machine:** small files in the plugin's data folder (`~/.claude/plugins/data/...` in Claude Code, Codex's plugin data folder in Codex, else your temp folder under `constella-agent-plugin`):
  - `sessions/<session id>.json`: which folders were already looked up, and which memory ids were already shown, in each session. Deleted after a week.
  - `debug.log`: only when `CONSTELLA_DEBUG=1`.
- **On this machine, shared by every tool:** `~/.constella/repos.json`, the repos the hooks have seen: their folders, when last used, and a short description read from the repo's own files (the `description` in `package.json` / `pyproject.toml` / `Cargo.toml`, else the first plain paragraph of `CLAUDE.md`, `AGENTS.md` or `README.md`, plus folder names). Never `.env` files, keys or source code. It never stores which memory box a repo uses (see below). Delete it any time; it fills again as you work.
- **The key:** in `~/.constella/credentials.json` (when `constella setup` saved it; mode 600), in Claude Code's secure store (when set with `/plugin configure`), or in your own environment variable. Setup also writes it into `~/.codex/config.toml` and `~/.cursor/mcp.json` when those tools are found.

## Other repos, and which memory box each one uses

Every repo has one memory box: personal, or the team named in its `.constella.json`. The hooks read that file fresh each time, so linking or unlinking a repo takes effect at once. **The box follows the repo:**

- **A session started outside a repo** (your home folder, or a folder of repos such as `~/Code`) gets the repos on this machine, the ones right inside that folder first. Each one comes with its own load call and its own save target, so "work on my backend" finds the backend and its team box.
- **A session in a team repo** sees the other repos of the same team only. Never another team's repos, never personal ones.
- **A session in a personal repo** sees no other repos at all.
- **The first edit in another repo** brings that repo's rules and pinned notes, read with that repo's box, and says where its saves go.
- **A clone of a team repo without `.constella.json`** stays personal, and the session says that the repo is linked in another folder.
- **The save guard** (Claude Code and Codex): a team save pinned to a repo that is personal on this machine, or linked to a different team, is refused before it is sent, and the AI is told to save it to `me` or ask you. The only way to share a repo's memory with a team is to link the repo (`constella team link`). It allows what it cannot judge: personal saves, saves with no repo, and repos this machine has never seen.
- **Where a memory applies** (Claude Code and Codex): a save made while working in a repo that does not say where it applies is sent back once. The AI is asked to name the repo, to say it is true everywhere (`places=[]`), or to name something else, such as a client. The repo is never filled in silently, and the same save sent again goes through.

## Cloud agents

- **claude.ai and Claude cloud sessions:** add Constella as a connector in claude.ai (URL `https://api.constella.app/mcp`). A session started with `claude --cloud` may not get your claude.ai connectors; the network secret [above](#claude-code-sessions-in-the-cloud) signs it in.
- **Anything with a shell** (CI, Codex cloud, Cursor Cloud Agents, other hosted agents): give it one secret, `CONSTELLA_API_KEY`, and run the tiny CLI. It talks HTTPS, needs no install, and prints JSON:

```sh
node scripts/constella.mjs doctor                    # setup check: ok / FAIL lines for node, repo, key, api
node scripts/constella.mjs where                     # repo, branch and the ready-made handoff id
node scripts/constella.mjs recall --query "auth flow" --files src/auth.ts,src/api/users.ts
node scripts/constella.mjs add --kind decision --id auth-refresh \
  --text "Tokens refresh in src/api/auth.ts only, because two refreshers raced." --path src/api/
node scripts/constella.mjs handoff --text "Goal: ... Done: ... Next: ... Open questions: ... Branch and key files: ..."
```

`--repo owner/name` overrides the repo found by git. `--client <name>` names the tool (default `agents`).

Keys entered by hand are for Constella's production servers. To use a different server, unset `CONSTELLA_API_KEY`, set `CONSTELLA_API_URL` and run `constella setup` to sign in there. If you set `CONSTELLA_MCP_URL`, use the same server and port.

Per-session handoff ids look like `handoff:agents:<24-hex>` when `--session-id` is given (or a fresh opaque `handoff:agents:task_<24-hex>` handle without one), so parallel sessions on the same branch never overwrite each other. Every memory `id` may use only letters, digits and `. _ : @ -` (at most 128 characters).

## Turn the hooks off

- Claude Code, only this plugin: `claude plugin disable constella@constella` (this also turns off its skills and MCP server).
- Claude Code, all hooks: add `"disableAllHooks": true` to your settings, or start one session with `claude --settings '{"disableAllHooks": true}'`. Claude Code cannot turn off one hook of a plugin by itself.
- Codex: see [codex/README.md](codex/README.md#turn-the-hooks-off).

The hooks never block the AI, with one exception: the save guard refuses a team save pinned to a personal repo, and sends a save back once when it does not say where it applies (see above). On any problem (no key, no network, an error, too slow) the start hook prints a short reminder to call `memory_recall`, and the other hooks print nothing (the save guard then allows the save). The start hook gives up after 3 seconds, the edit hook after 1.5 seconds.

## Troubleshooting

Turn on the debug log and start a new session:

```sh
export CONSTELLA_DEBUG=1
```

Each hook run then adds one line to `debug.log` in the plugin's data folder: which hook, whether a key was found, the repo, the answer's status or error, how many items, and how long it took. The key and anything that looks like a token are replaced with `[key]`. Nothing goes to the AI or the terminal.

Common answers:

- `outcome: "no_key"`: no `api_key` set and no `CONSTELLA_API_KEY`.
- `status: 401`: the key is wrong or was deleted. Make a new one in **Settings > Developer**.
- `error: "timeout"`: the server took longer than the hook's time limit. The session goes on without it.
- Memory shows up for the wrong repo: check `git remote get-url origin`, or run `node scripts/constella.mjs where`.
- Not sure what is wrong: `node scripts/constella.mjs doctor` checks Node, the repo, the key and the server, one line each. It never prints the key.
- Codex, and no memory block at all: the hooks are not trusted. See [codex/README.md](codex/README.md#4-trust-the-hooks).

## For developers

```sh
npm test                      # node --test test/*.test.mjs, no network, no real key
claude plugin validate .      # checks the manifest, marketplace, hooks, skills and MCP file
```

The tests start a fake Constella API on `127.0.0.1` and run the hook the way Claude Code and Codex run it.

To check against a real server (production by default), with your own key:

```sh
CONSTELLA_API_KEY=csk_... python3 dev/live_check.py              # or --api http://127.0.0.1:8030
```

It saves a decision and a handoff as Claude Code, reads them back like a new session, lets Codex replace them,
runs the real start hook and `doctor`, then forgets everything it saved. It only uses a made-up repo
(`constella-e2e/prod-check-<time>`) and never prints the key.

To check that every read path agrees after a replace:

```sh
CONSTELLA_APP_KEY=... npm run test:live       # a fresh user per trial (recommended)
CONSTELLA_API_KEY=csk_... npm run test:live   # your own space, a made-up repo per trial
```

Each trial saves decision A pinned to `api/`, then B with `replaces` set to A, waits until B is visible, and asks
every read path the same question: recall with repo + files + query, recall with repo + files, recall with a query
only, search, the list, and the list with `?kind=decision`. On every path B must come back, A must not come back as
its own item, and B's kind must be `decision` wherever the route shows one. It prints a table (path, trials,
failed, first problem), forgets what it saved, and never prints the key. `CONSTELLA_READ_PATH_TRIALS` sets the
number of trials (default 3); `CONSTELLA_API_URL` points it at another server. `npm test` runs the same checks
against a fake API, with and without the bugs they were written for.

License: MIT (see [LICENSE](LICENSE)).

Privacy policy: https://www.constella.app/legal/privacy-policy
