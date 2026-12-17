# neo-runner

Connect your Mac to Neo so your AI crew runs locally on your own hardware.

neo-runner keeps one outbound connection open from your Mac to Neo. When you start an agent in Neo, it runs here, in
tmux, with the Claude Code, Codex or Gemini login you already have on this Mac. Neo shows you the terminal; your
code, your logins and your files stay on your machine.

macOS only. Needs Node.js 22 or newer and tmux (Homebrew installs both).

## Install

The repository is private, so your git needs access to `flayerlabs/neo-runner` (for example `gh auth setup-git`).

```sh
brew tap flayerlabs/neo-runner https://github.com/flayerlabs/neo-runner
brew install flayerlabs/neo-runner/neo-runner
```

## Pair this Mac

In Neo, open Settings, Your hardware, Connect a machine. Neo shows the pairing command with your Neo URL and a
one-time code. Run it, then start the service:

```sh
neo-runner pair --base <neo-url> --code <pair-code>
brew services start neo-runner
```

`brew services` starts neo-runner now and again at every login. While it runs, it keeps the Mac awake (through
macOS `caffeinate`), so keep the Mac on power. Logs go to `$(brew --prefix)/var/log/neo-runner.log`.

If this Mac was paired with the older one-line installer, it is already paired: neo-runner reads the same
`~/.neo-runner` folder. Remove the old LaunchAgent first, so two copies do not connect with one token:

```sh
launchctl bootout gui/$(id -u)/studio.neo.runner
rm -f ~/Library/LaunchAgents/studio.neo.runner.plist
brew services start neo-runner
```

## Commands

| Command | What it does |
| --- | --- |
| `neo-runner pair --base <url> --code <code>` | Pair this Mac once. Keeps any folders you mapped. |
| `neo-runner run` | Stay connected. `brew services start neo-runner` runs this for you. |
| `neo-runner map` | List the folders you mapped. |
| `neo-runner map <product-slug> <folder>` | Agents for that product work in a folder you already have. |
| `neo-runner unmap <product-slug>` | Go back to `~/NeoWorkspaces/<product-slug>`. |
| `neo-runner status` | Version, paired URL, runner ID, mapped folders, whether the token is there and the process is running. |
| `neo-runner seat list` | Every seat on this Mac, per provider: label, open or cooling, and which folder it is in. |
| `neo-runner seat add <claude\|codex\|gemini> [label]` | Sign a new seat in through your browser. The label defaults to `seat-1`, `seat-2`... |
| `neo-runner seat remove <claude\|codex\|gemini> <label>` | Delete a seat from `~/.neo-runner/seats`. |
| `neo-runner --version` | Print the version. |
| `neo-runner --help` | Print the commands. |

By default each product works in `~/NeoWorkspaces/<product-slug>/<role>`. If you map a git repository, each agent
gets its own git worktree of it on a branch named `agent/<role>`, so two agents never share a checkout. A mapped
folder that is not a git repository is used as it is. The product slug is the product's name in its Neo link.

An unmapped product whose remote Neo knows (an `https://` or `git@` URL only) is cloned once into
`~/NeoWorkspaces/<product-slug>/_repo`, and every role and worker gets a git worktree of that clone, the same way. The
clone never prompts for a password: give this Mac access first (`gh auth login`, or an ssh key for `git@` remotes). If
it fails, the agent does not start, and the error says what to do. A role folder that already has work in it from
before is kept as it is; a worker's never is.

Under Homebrew, agent panes find `studio-team` and `studio-whip` through `$(brew --prefix)/opt/neo-runner/libexec/bin`,
which follows `brew upgrade`, so a pane started on the previous version keeps working.

`status` never prints the token. It only says whether it is present.

## Seats

A seat is one subscription login on this Mac that neo-runner counts for Neo: a Claude, Codex or Gemini account.
Add as many as you have:

```sh
neo-runner seat add claude            # label seat-1, or the next free seat-N
neo-runner seat add codex work        # your own label
neo-runner seat add gemini            # agy works too
neo-runner seat list
neo-runner seat remove codex work
```

`seat add` makes `~/.neo-runner/seats/<claude|codex|agy>/<label>` (mode 700) and runs the provider's own sign-in in
your terminal, so the browser opens on this Mac:

- Claude: `claude setup-token`. The long-lived token it prints is saved to `<seat>/token` (mode 600). The terminal
  recording used to catch it is deleted straight away.
- Codex: `codex login` with `CODEX_HOME` set to the seat, which writes `<seat>/auth.json`.
- Gemini: `agy login` with `HOME` set to `<seat>/home`, checked afterwards with `agy login --status`.

If the sign-in is cancelled or fails, the seat folder is removed and nothing is counted.

One account is one seat. If the account you sign in to already has a seat on this Mac, in either folder, `seat add`
removes the new folder and says `Already added as "<label>"`; nothing is added and it exits 0. To tell accounts apart
the runner reads each seat's login locally and keeps only a SHA-256 hash of it in memory: Codex by the user in the
ChatGPT workspace (the `sub` or email in `auth.json`'s token, with its `account_id`, so teammates in one Team
workspace stay separate seats), Claude by its token, `.credentials.json`, `.claude.json` account or Moongate's
`identity.json` email, Gemini by its Google login. Two folders already holding the same account are counted once,
picked as one seat, and `seat list` marks the later one `duplicate of "<label>"` (Moongate's folder wins), so you can
remove it. Two separate `claude setup-token` runs on one account give different tokens and no email, so `seat add claude` only
catches a duplicate when it is the same token; check `seat list` after adding a Claude account you may already have.

`seat list` also shows the seats Moongate keeps in `~/.moongate/accounts`, and says when a provider has no seats
but this Mac's own CLI login is there (Neo counts that as one seat). It never prints a token or a file's contents.
`seat remove` only deletes inside `~/.neo-runner/seats`. For a seat in `~/.moongate/accounts` it prints the path and
leaves it alone. Removing a seat does not sign the account out with the provider.

When Neo starts an agent, the runner picks the seat itself: the open seat with the fewest live agents, then the
one used longest ago (by this runner or by Moongate, from `lastUsed` in the seat's `state.json`, which the runner
writes back for its own seats only), so three agents started together use three seats. Claude gets the seat's `token` as
`CLAUDE_CODE_OAUTH_TOKEN`, Codex gets `CODEX_HOME` set to the folder holding its `auth.json`, and agy gets `HOME`
set to `<seat>/home`. Seats cooling (`until`, `resetsAt` or `coolingUntil` still ahead), out of credits (`out`) or
switched off (`builds: false`) in their `state.json` are skipped, as Moongate skips them. With no open seat the
agent uses this Mac's own CLI login. Neo never learns which seat an agent is on, and the token is never written to
a log or a command line.

Nothing about seats is sent to Neo except two numbers per provider in the heartbeat: how many seats are usable and
how many are open now. A new seat is in that count within 30 seconds. No token, email or label leaves this Mac.

## Team CLIs in agent sessions

neo-runner ships the `studio-team` (lead) and `studio-whip` (whip) CLIs. Every agent it starts has them first on
`PATH`, and `STUDIO_DAEMON_URL` set to the Neo URL this Mac paired with, so they talk to Neo directly. They are
not put on your own `PATH`: under Homebrew they stay in `$(brew --prefix neo-runner)/libexec/bin`.

If `STUDIO_DAEMON_URL` is unset, or still points at a local daemon (`127.0.0.1`, `localhost`), as in a session that
moved here from a local Studio OS daemon, both CLIs use the `base` URL in `~/.neo-runner/config.json` instead.

Nothing else changes: they still need the token Neo gives each lead or whip session (`STUDIO_LEAD_TOKEN`,
`STUDIO_WHIP_TOKEN`), and Neo checks it on every call.

QA sends a worker's work back with `studio-team worker-clean <wrkId> --send-back --summary "<what to fix>"` (from
0.4.15). The same worker fixes it on its own branch: Neo types QA's notes into its session, or removes its worktree and
starts it again, and the runner checks out `agent/<role>` with every earlier commit. `studio-team workers --landing`
shows how many finished runs landed and how many send-backs continued.

Any session can publish a built folder to Neo Cloud with `studio-team deploy --dir <build-dir> [--app <name>]` (from
0.4.17), and list its product's live URLs with `studio-team deployments`. It uses the lead token when there is one,
else the session's own. The CLI skips `.git`, `node_modules`, `.env*`, keys and symlinks, checks Neo's limits (2,000
files, 25 MiB per file, 64 MiB in total), and sends the rest gzipped to Neo. No Cloudflare secret is on this Mac.

## Agent status and product files

When the runner starts a Claude Code agent, it makes sure the agent's folder has Neo's three status hooks
(`UserPromptSubmit` working, `Stop` idle, `Notification` needs approval) in `.claude/settings.local.json`. They are
merged into whatever is already there, never twice, and kept out of git through the repo's local `info/exclude`. A
`settings.local.json` git tracks, or one that is not valid JSON, is left alone.

Every 15 seconds the runner sends Neo the few small state files it shows for a product, only when one changed:
`.studio/lead-queue.json` and `company-os/ROADMAP.md`, `DECISIONS.md`, `GOALS.md`, `CONTEXT.md` and `SPECS.md` (the
newest copy across the mapped repo and the lead's worktree), and each role's `.studio/waiting-on-founder.json` and
`.studio/review-ready.json`. It looks in mapped repos, their `<product>-<role>-wt` (or `<repo>-<role>-wt`) worktrees
beside them, `~/NeoWorkspaces/<product>/<role>`, and any other git worktree of a mapped repo whose folder or
`agent/<role>` branch names its role (`git worktree list`, checked once a minute). Only those paths, regular files only (never a symlink), 256 KB at most. A signal
file that is deleted is sent as cleared. Files go in batches of at most 32.

Before a `.studio/review-ready.json` is sent, the files its card shows go up on their own: the paths in `screenshots`,
`videos`, `concepts[].screens[].url`, `doc`, `document`, `penFile` and `files`. Only plain relative paths inside the
worktree that wrote the card (no URL, no `..`), of kind png, jpg, jpeg, webp, gif, mp4, webm, md, txt or pen, regular
files, 15 MB at most. A file goes again only when its SHA-256 changes. The same goes for every such file under a
worktree's `.studio/deliverables/` (three folders deep, 60 files per worktree, never `node_modules` or a symlink), so a
card posted straight to Neo still gets its media.

`studio-team review` does the same on the spot: on a Mac paired with a remote Neo, each file it names (`--screenshots`,
`--videos`, `--doc`, `--pen`) goes to Neo with this Mac's runner token before the card is posted. A file that is
missing, outside the worktree or fails to upload is a warning on stderr; the card still goes.

Files the founder uploads in Neo come the other way, pulled by the runner (Neo never pushes): CoS chat attachments
(`.studio/cos-attachments/<uuid>.<ext>`) and Decision and Review references (`company-os/references/<file>`). Every
15 seconds the runner asks Neo for the list and downloads what differs into the product's mapped repo, then copies it
into every worktree of that product; a new agent's worktree gets the repo's copies before its first prompt. The runner
checks every rule itself, whatever Neo sends: only those two flat folders and their exact name patterns, only safe
kinds (images, video, PDF, docs, sheets, text, source files, pen, zip; never scripts, apps, installers, macro files),
24 MB per attachment, 100 MB per reference, 100 downloads per pass, the SHA-256 checked before anything touches disk,
only products this Mac already knows, never through a symlink, written `0600` (never executable) with an atomic
rename. A `.zip` is never unpacked and nothing downloaded is ever run. A Neo without this feature (404) is skipped
quietly.

Before an agent starts, its folder (and the mapped repo it is a worktree of) is marked trusted for Claude Code
(`projects.<folder>.hasTrustDialogAccepted` in `~/.claude.json`) or Codex (`trust_level = "trusted"` in the seat's
`config.toml`), so a new worktree never waits on a trust prompt. Only that one key is added; a file that does not
parse is left alone, and a `trust_level` you set yourself is kept.

## Chief of Staff turns

Neo's Chief of Staff can run a turn on this Mac (the `runCosTurn` request), on this Mac's seats instead of Neo's
server. Neo sends the prompt, an optional system prompt, a model name, the product and a timeout; everything else is
fixed here:

- Claude runs read-only: `claude -p --output-format json --no-session-persistence --max-turns N
  --tools Read,Grep,Glob --strict-mcp-config --disallowedTools Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch`, the
  prompt on stdin (never on a command line), in the product's mapped
  folder (else `~/NeoWorkspaces/<slug>`, else `~/NeoWorkspaces`). Nothing is saved. No `--permission-mode plan`:
  Claude Code's plan-mode prompt overrides the Chief of Staff's own and stops it emitting action tags (fixed in 0.4.13).
- An open seat is picked the same way as for agents; on a usage limit the turn moves to the next open seat (up to 4).
  API keys in the runner's environment are never passed on, so turns use subscription logins. Neo is told only a hashed
  seat reference, never the seat's label.
- agy is **off by default**: no agy flag keeps it read-only (headless, it can write files and run commands). To allow
  agy turns anyway, add `"cosAgy": true` to `~/.neo-runner/config.json`.
- At most 4 turns run at once; a turn is killed at its timeout (10 s to 5 min, default 3 min).

## Vault secrets

Neo can write a product's Vault secrets to this Mac (the `syncVaultFiles` request) as
`~/.config/<product>/<name>.env`, the same file and format Studio OS's Vault writes, and remove one again
(`removeVaultFile`). The runner says it can in its hello (`capabilities.vaultSync`). Every request is checked here:

- product slugs `a-z 0-9 -`, file names `name.env` (no leading dot, no `..`, no slash), key names `UPPER_SNAKE_CASE`,
  one-line values; at most 64 keys and 128 KiB per file, 50 files per request. The whole request is checked before
  the first file is written.
- no symlink at the product folder or the file; the folder must resolve to exactly `~/.config/<product>`.
- an existing file is replaced or removed only if the Vault wrote it (its first line is the Vault's header), so a
  product named like another app's `~/.config` folder never touches that app's files.
- the folder is set to 0700, the file written 0600 to a temp file, synced to disk and renamed into place.
- no value is ever logged or sent back to Neo: the answer is the product, the file name and a key count.

To turn it off, add `"vaultSync": false` to `~/.neo-runner/config.json` and restart; Neo is told in the next hello.

## Updates

neo-runner never updates itself and never downloads code. A new version reaches your Mac only when you run:

```sh
brew upgrade neo-runner
brew services restart neo-runner
```

## Security and privacy

**Network.** One outbound WebSocket over TLS to the Neo URL you paired with, one HTTPS request when you pair, and an
HTTPS request to the same URL when a product file above changed (checked every 15 seconds), and HTTPS requests to the
same URL for the founder's uploads (listed every 15 seconds, downloaded only when one changed).
neo-runner opens no listening port, so nothing on the internet or your network can connect to it.

**What Neo can ask it to do.** Start, prompt, read, attach to and stop agent sessions in tmux, run a read-only Chief
of Staff turn, and write or remove Vault `.env` files under `~/.config` (see "Vault secrets"; off with
`"vaultSync": false`), and nothing else. Every request is checked on your Mac before it runs:

- only tmux sessions named `studio__<product>__<role>`;
- only the Claude Code, Codex or Gemini CLIs, or a plain zsh, found on this Mac, never a program path Neo sends;
- CLI arguments as a list, never a shell string;
- only the keys 1, 2, 3, Enter, Escape, Up and Down;
- only `STUDIO_*` environment variables for a session, set in tmux rather than on a command line;
- only folders under `~/NeoWorkspaces`, or a folder you mapped yourself (never `/` or your home folder).

Anything else is refused.

**What leaves your Mac.** Every 3 seconds, a heartbeat with:

- CPU, memory and free disk figures, and uptime;
- the machine's generic Apple model ("Mac Studio", "MacBook Pro"), chip and memory size. Never the computer name,
  host name or your login name;
- seat capacity: per provider (Claude, Codex, Gemini), two numbers, how many logins are usable and how many are
  open now. Never an email, a token or a folder name;
- token usage: per product slug, four counts (total, output, today, last 7 days) and the time they were counted.
  neo-runner reads the CLIs' local transcripts only to find usage counters and the working folder that tells it
  which product they belong to. No prompt, reply, code, file path, email or credential is kept or sent. A Codex
  transcript from a folder that belongs to no Neo product is never read past its first line, and a Claude Code
  project folder that belongs to no Neo product is never opened.
  The counting runs in its own background thread every 60 seconds, so it never delays the connection or a heartbeat;
  the first count on a busy Mac can take a minute or two to reach Neo.

The product files listed under "Agent status and product files" are sent, with their contents, when they change.
Nothing else from your repos is read for Neo.

The terminal you open in Neo streams the agent's tmux session, which is what you asked to see.

**What stays on your Mac.** Your CLI logins and API keys, your code (apart from those product files), your prompts
and transcripts. The runner token
is stored in `~/.neo-runner/token` (mode 600) and only ever sent to the Neo URL you paired with.

**Unlinking.** Remove the machine in Neo and neo-runner stops the next time it connects. To remove it from the Mac:

```sh
brew services stop neo-runner
brew uninstall neo-runner
rm -rf ~/.neo-runner
```

## Development

```sh
npm test            # node --test test/*.test.mjs
ruby -c Formula/neo-runner.rb
```

`bin/studio-team` and `bin/studio-whip` started as copies of the daemon's CLIs in `studio-os-neo`
(`packages/daemon/bin`) and have since drifted both ways: this copy has its own `daemonBase()` (paired URL and token),
review-card media upload and session-token routing, and the daemon's has commands this one lacks. Do not copy the
files over each other; port the daemon's changes hunk by hunk, as 0.4.17 did for `deploy`.

No npm dependencies: neo-runner uses only Node.js built-ins, plus `tmux` and, when present, `python3` for resizable
terminals.

## License

MIT. See [LICENSE](LICENSE).
