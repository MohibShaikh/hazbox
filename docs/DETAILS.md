# hazbox: the details

Everything the [README](../README.md) leaves out: what exactly the box blocks and how each piece is tested, how it compares, what it costs, what it's been run against, and every limit.

## See your exposure first

`npx hazbox check` lists what code running in your terminal can reach right now. It prints names only, never contents. Its only network call is one empty `HEAD` request to example.com, to see whether the network is reachable. On the machine I built this on it found 28 things, among them the SSH keys behind the ssh-agent, Docker, both D-Bus buses, 55 other daemon sockets (on 2026-12-01), and Claude, Codex and GitHub logins.

## What the box blocks

Every row is backed by a test in `test/box.test.mjs`, which plants fake secrets in a throwaway home and runs on every push. For each protection I also checked that turning it off makes its test fail.

| Inside the box | |
|---|---|
| SSH keys, npm, GitHub, cloud, Docker, Cargo and PyPI credentials, GPG, Claude and Codex logins, browser profiles, Slack, Discord, keyrings | hidden. Your home is replaced by an empty per-project home |
| ssh-agent, Docker, D-Bus (session and system), and every other unix socket under `/run`, `/tmp`, `/var/tmp` and `/dev/shm` | absent, with or without `--offline` |
| services listening on your localhost (databases, dev tools, local AI proxies), abstract unix sockets, this machine's other addresses, and containers or anything else on its other networks (Docker bridges, VPNs) | unreachable when `passt` is installed: the box gets its own network from pasta. `--localhost 5432` lets one port through. Without passt, hazbox says so once. If passt is installed but can't start, hazbox warns on every run and `hazbox check` shows the fix |
| secret env vars | removed. Only a short allowlist passes, plus anything you add with `--env NAME`. Values you pass are never put on a command line, where other users on the machine could read them |
| other processes and their env, including the sandbox helper's own | invisible (separate PID namespace, helper starts with an empty env) |
| open files and sockets the calling program left open (editors, agents, terminal multiplexers, CI runners) | replaced with `/dev/null` before the command starts. stdin, stdout and stderr pass through as they are |
| your other projects | invisible |
| `.git` | read-only. Code inside can't plant a hook, a `core.fsmonitor` command or a `commondir` redirect, and can't rename or replace `.git`. A git command that tries to write says so and points to `--git-write` |
| git metadata planted by an earlier run (`core.worktree`, a `.git` file pointing at another repo) | can't widen the next run. hazbox reads the project and its git dirs from disk instead of asking git, and refuses pointers that aren't this project's worktree or submodule |
| the kernel session keyring, and typing into your terminal (`TIOCSTI`, `TIOCLINUX`) | blocked by a seccomp filter. The names of your keys (`/proc/keys`) are hidden too. The filter exists for x86-64 and arm64; on other CPUs hazbox refuses to run |
| Node, Python, Rust, Go and other toolchains in your home | read-only, so nothing can replace a CLI you later run outside. uv's credential store isn't mounted |
| Claude Code | runs inside. Its installed versions are read-only, so nothing in the box can replace the `claude` you run outside. Your real `~/.claude` and `~/.claude.json` stay hidden |
| your agent instructions and skills | `hazbox claude` gets `~/.claude/CLAUDE.md`, `skills`, `agents` and `commands` read-only, and `hazbox codex` gets `~/.codex/AGENTS.md`, `prompts` and `skills`. Never their logins, settings or MCP config, and other commands get none of it |
| mounted drives (`/media`, `/mnt`) | hidden |
| `/etc/shadow`, `/etc/gshadow` | replaced with an empty file, in case the host's permissions are wrong |
| the project | read-write, as normal. hazbox adds no files to it |
| git | status, diff and log work. Commits need `--git-write`, which keeps hooks, config and `config.worktree` read-only and refuses a `.git` whose hooks or config is a symlink. Submodules' and other worktrees' git dirs stay read-only even then; to commit inside one, run hazbox from it. Worktrees and submodules work |
| dev servers | reachable from your browser at `localhost` or `127.0.0.1`. Stopping hazbox stops them |
| a project inside a folder whose box is running (a nested repo or submodule) | refused until that box stops: code in it could swap this project's folder or `.git` for a symlink while this box is set up. Every mount of the project and its git dirs is also checked against the mount table inside the box before the command starts |
| the box after hazbox stops | gone. If hazbox is killed outright, the box goes with it; a command that ignores SIGTERM is killed 5 seconds later |
| `--offline` | no network at all, localhost and abstract unix sockets included |
| your home, `~/.ssh`, `~/.config` and other credential folders, system folders, `/tmp` and `/var/tmp` themselves | refused as a project. An empty folder works as is (for scaffolders). A folder with files but no git repo or project file needs `--here` |

## Compared with other sandboxes

Measured with `scripts/compare.sh` on Ubuntu 26.04, kernel 7.0, 2026-12-01. Run it on your machine to check.

| | exposed |
|---|---|
| no sandbox | 28 |
| **hazbox 1.0.0** | **1** (outbound network) |
| nono 0.82.0, `run --allow . --read <node>` | 6: secret env vars, ssh-agent, Docker, D-Bus session, D-Bus system bus, network |
| srt 0.0.83 (Anthropic sandbox-runtime), default settings | did not start. Ubuntu's AppArmor user-namespace restriction blocks its seccomp helper |

nono also needed `--read` for an fnm-installed Node before it would start. I confirmed nono's gaps with real calls: the Docker API answered, `ssh-add -l` listed the keys, and the token was in the environment.

## Speed

hazbox adds a fixed cost to each command: about 0.15 to 0.2 s on my laptop, of which roughly 60 to 80 ms is pasta setting up the box's network. On anything that runs longer than a few seconds it's noise.

Measured with `scripts/bench.mjs` (median of alternating bare and boxed runs) on a laptop with an i7-8650U in its balanced power profile, Ubuntu 26.04, Node 22.17.1, bwrap 0.11.1, passt 2026-01-20, 2026-12-01. The laptop was busy with other work (load average about 3.5); I expect a quiet machine to do better, but that is a guess:

| command | bare | hazbox |
|---|---|---|
| `node -e 0` | 41 ms | 241 ms |
| `npm --version` | 190 ms | 348 ms |
| `npm run build` (new Vite + React app) | 1.08 s | 1.16 s |

The first install in a project takes as long as it does without hazbox. The box reads your npm cache through an overlay, and anything it writes goes to a separate layer for that project, so your cache and other projects never see it. Three rounds of `npm ci` in a fresh project took 17.1 to 17.6 s boxed and 17.4 to 19.5 s bare. Without the overlay the first install took 58 s, because the box started with an empty cache. The overlay needs bwrap 0.10 or newer. Ubuntu 22.04 and 24.04 ship older versions, so there the first install in each project downloads everything once.

Packages the box downloads stay in that project's layer, never in your real cache, so a second project downloads them again. Sharing them would let one project plant packages another one installs. `hazbox prune` cleans up.

pnpm's store works the same way. Measured once each on the same laptop, installing 151 packages from a lockfile with a warm store took 3.3 s in a new project and 1.3 s after that, against 1.0 s bare. Before the overlay, the first boxed install downloaded everything and took 59 s.

## Compatibility

I ran install, typecheck, lint, test and build for 9 of my own projects inside the box with `scripts/real-projects.sh`: 4 Vite + React apps, 2 Next.js sites and 3 TypeScript projects, one of them on pnpm. On the latest run (2026-12-01, with pasta networking), 28 of 30 steps passed. The other 2 failed the same way outside the box. One test suite has a test that already fails (6144 pass and 1 fails, in and out of the box), and one project has no ESLint config. No step failed only in the box.

## Coding agents

Claude Code 2.1.332 and Codex 0.172.0 both run in the box. I tested each on 2026-12-01 with a real model call. Codex talked to a Claude model through a local OpenAI-compatible proxy, since I had no OpenAI key to hand. Each ran shell commands, wrote a file in the project, and got "No such file or directory" for `~/.ssh`.

hazbox never reads, stores or forwards your agent login. The box can't see `~/.claude` or `~/.codex`, so an agent starts logged out, with its first-run setup screens. Your instructions and skills come along read-only (see the table above). You have two ways in:

- Pass a token yourself with `--env`. This is how I tested, with `hazbox --localhost 8317 --env ANTHROPIC_BASE_URL --env ANTHROPIC_AUTH_TOKEN claude` against a model proxy on my localhost. Code that runs during that command can read the token, so use one you can revoke.
- Log in inside the box. The login is saved in that project's box home, so you do it once per project. But every later run in that project can read it, a plain `hazbox npm install` included. I haven't tested logging in this way.

Turn off the agent's own sandbox. On Ubuntu 26.04, AppArmor stops a bubblewrap sandbox from starting inside another one, so Codex refuses to run commands until you use `--dangerously-bypass-approvals-and-sandbox`. hazbox is the sandbox there. Claude Code's sandbox is off by default.

## Limits

Read these before you trust it.

- **Allowed sites can still carry data out.** The default list holds sites that accept uploads: code with its own npm or GitHub account could publish or push the project's files, `.env` included, there. It can't reach a server of its own. Every `--allow` widens this, and `--open-net` removes it.
- **Only ports 80 and 443 go through the proxy**, so git over ssh doesn't work in the box. Use https remotes.
- **Node's built-in `fetch` follows the proxy settings from Node 24** (`NODE_USE_ENV_PROXY`). With older Node, `fetch` gets no network in the box; npm, pnpm, yarn, git, curl, pip, cargo and the agents use the proxy.
- **Without `passt` installed on Linux, the network limit can't be enforced**: programs that use the proxy settings are limited, others reach the whole internet. **Your localhost is open too.** Code in the box can then reach services listening on localhost and abstract unix sockets, X11 among them (which matters only if your X server lets same-user clients in without a cookie; `hazbox check` tests for that). hazbox tells you once.
- **With passt, networks that appear after the box starts aren't blocked**, such as a VPN you connect mid-run. The next run picks them up.
- **With passt, the box is IPv4 only, and ports it listens on are forwarded to your machine**, so dev servers work. A server in the box that listens on all interfaces (such as `vite --host`) is reachable from your network too, as it would be without hazbox; one that listens on localhost only is not. Code in the box could also listen on a free port that a program outside expects to find its own service on, such as 5432 while your Postgres is stopped.
- **Git hooks kept in the project are project files.** If your repo uses `core.hooksPath`, husky or lefthook, the hooks live in the project, so code in the box can change them like any other file.
- **Project files are fair game.** The box protects everything outside the project. Inside it, code can read and change anything, including `.env`, `package.json` scripts, `.vscode/` settings that your editor may run later, and `.claude/settings.json` hooks that Claude Code runs when you next use it outside the box. That includes git: in a folder that isn't a repo, or in a nested repo inside the project, code can write a `.git` whose config your editor's git integration would then run outside the box.
- **`--git-write` makes the git dir writable.** Hooks and config stay read-only, but code inside can add a file like `.git/commondir` that points host git at another config. The next `hazbox` run refuses to start if it finds one, but git commands you run before that will follow it. Use `--git-write` for agents you'd let commit anyway.
- **The box can read your npm cache and pnpm store** (`~/.npm/_cacache`, `~/.local/share/pnpm/store`), which hold every package you've installed, including private ones from other projects. It can't change them. Nothing else in `~/.npm` is visible.
- **Anything you pass with `--env` is visible to all code in the project.** That includes code an earlier run left in `node_modules` or in the project's box home, which persists between runs so caches stay warm.
- **On macOS the box is weaker than on Linux.** [The differences are listed below.](#macos)
- **The rest of the system is readable**, read-only: `/usr`, `/etc`, `/opt`, `/var/lib` and the like, as for any program you run. Your home, `/tmp`, `/run` and mounted drives are not.
- **bubblewrap before 0.12 has CVE-2026-87766**: while setting up mounts, it follows symlinks in folders the box can write and can create empty files outside the box. hazbox removes any symlink on the way to a mount point before starting bwrap, which a test checks, but a box of the same project running at that moment could plant one again in between. Upgrade to bwrap 0.12 when your distribution has it; Ubuntu 26.04's 0.11.1-1ubuntu0.3 dropped its fix for this.
- **It is not a VM.** A kernel exploit escapes it, as it escapes every container-style sandbox.
- **`hazbox check` looks for Docker only at its standard socket paths.**

## macOS

On macOS, hazbox uses the sandbox built into the system (`sandbox-exec`), so there's nothing to install. The kernel checks every file open, socket connect and system service lookup against a profile hazbox writes for the project. It checks the real path after symlinks, so a symlink in the project can't point the box at your home.

What it blocks, each with a test that runs on GitHub's macOS 14 and current macOS machines:

- **Your home, other users' homes, mounted drives and the shared temp folders.** The box gets its own home and temp folder per project, as on Linux.
- **Writes anywhere except the project and the box's own home.** Toolchains in your home (nvm, `~/.cargo/bin` and the like) run but can't be changed.
- **The keychain, the clipboard, and starting programs outside the box** with `open` or Apple Events.
- **Unix sockets** (ssh-agent, Docker) and **your localhost**, except ports you pass with `--localhost`.
- **Signals to your other processes**, secret env vars, `.git` writes (`--git-write` works as on Linux).

Where it's weaker than Linux:

- **File and folder names in your home are visible**, along with sizes and dates. Contents aren't. Programs need the names to find their way to the project.
- **A server on your machine that listens on all interfaces is reachable** through your machine's network address. macOS can block only localhost by address; on Linux, pasta blocks every address of the machine.
- **Your other processes are visible** (`ps`), though the box can't signal them. Their env vars stay private, as macOS keeps them from other programs anyway.
- **Typing into your terminal isn't blocked.** On Linux a seccomp filter stops it; macOS has no equivalent hazbox can use.
- **The box doesn't read your npm cache.** Its npm cache starts empty in each project's box home, so the first install there downloads everything.
- **Agents don't get your instructions and skills** (`~/.claude/CLAUDE.md` and the rest); Linux mounts them read-only. Logging an agent in inside the box is untested on macOS.
- **Apple has marked `sandbox-exec` deprecated** for years. It still ships in current macOS and the tests run on every change, but Apple could change it.

## Network

Unless you pass `--open-net` or `--offline`, the box reaches only these sites, through a proxy hazbox runs outside it:

- package registries: npm, yarn, JSR, PyPI, crates.io, the Go module proxy, RubyGems, Maven Central, and nodejs.org for native module headers
- git hosts: GitHub (including release downloads), GitLab, Bitbucket
- coding agents: the Anthropic and OpenAI APIs and their login pages

The box has no other route out: on Linux, pasta's network has no routes except to the proxy; on macOS, the sandbox profile denies every connection except to it. A tool that ignores the proxy settings gets no network. The proxy also refuses any allowed name that resolves to an address on your machine or your network.

When the box tries a site that isn't allowed, hazbox prints it once, with the flag that allows it:

```
hazbox: blocked a connection to api.stripe.com:443: api.stripe.com is not on the allowed list. To allow it: hazbox --allow api.stripe.com <command>, or add it to ~/.config/hazbox/allow.
```

`--allow .example.com` allows example.com and its subdomains. `~/.config/hazbox/allow` holds your permanent additions, one per line; the box can't read or change it.

## Install

```sh
npm i -g hazbox                      # or use npx hazbox ...
sudo apt install bubblewrap passt    # Linux: Debian/Ubuntu; dnf/pacman have both too
```

On macOS, `npm i -g hazbox` is all you need.

passt is optional but recommended: without it, code in the box can reach services on your localhost.

Requires Node 18.17 or newer.

Ubuntu 23.10 and later block the user namespaces bwrap needs unless an AppArmor profile allows it. Ubuntu 24.04's bubblewrap package has no such profile. If yours is missing one, hazbox runs nothing and prints the one-time `sudo` command that adds it. Ubuntu 24.04's passt package has the same gap for pasta; there hazbox runs without pasta, and says so once with the matching command. CI applies both printed commands on Ubuntu 24.04 and checks that hazbox works, with pasta, afterwards. Each profile lets any program use that tool (bwrap or pasta) to create user namespaces, which is the thing Ubuntu restricts by default; nothing else changes.

## Cleaning up

Each project's box home and cache layers live in `~/.local/share/hazbox/projects`. `hazbox prune` deletes those of projects that no longer exist. `hazbox prune --all` deletes them all, agent logins made inside the box included.

## Package cards

`hazbox x <package>` shows the version, publish date and publisher, weekly downloads, size, dependency count, install scripts, and whether it was built in CI with provenance or trusted publishing. It warns on versions under 7 days old, packages under 30 days old, a publisher change since the previous version, install scripts, hand-published releases and low usage. Then it asks before running that exact version in the box. `--json` prints the card for scripts and agents.
