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
| `neo-runner --version` | Print the version. |
| `neo-runner --help` | Print the commands. |

By default each product works in `~/NeoWorkspaces/<product-slug>/<role>`. If you map a git repository, each agent
gets its own git worktree of it on a branch named `agent/<role>`, so two agents never share a checkout. A mapped
folder that is not a git repository is used as it is. The product slug is the product's name in its Neo link.

`status` never prints the token. It only says whether it is present.

## Updates

neo-runner never updates itself and never downloads code. A new version reaches your Mac only when you run:

```sh
brew upgrade neo-runner
brew services restart neo-runner
```

## Security and privacy

**Network.** One outbound WebSocket over TLS to the Neo URL you paired with, plus one HTTPS request when you pair.
neo-runner opens no listening port, so nothing on the internet or your network can connect to it.

**What Neo can ask it to do.** Start, prompt, read, attach to and stop agent sessions in tmux, and nothing else.
Every request is checked on your Mac before it runs:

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

The terminal you open in Neo streams the agent's tmux session, which is what you asked to see.

**What stays on your Mac.** Your CLI logins and API keys, your code, your prompts and transcripts. The runner token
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

No npm dependencies: neo-runner uses only Node.js built-ins, plus `tmux` and, when present, `python3` for resizable
terminals.

## License

MIT. See [LICENSE](LICENSE).
