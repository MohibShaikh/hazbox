# hazbox: the details

Everything the [README](../README.md) leaves out: what exactly the box blocks and how each piece is tested, how it compares, what it costs, what it's been run against, and every limit.

## See your exposure first

`npx hazbox check` lists what code running in your terminal can reach right now. It prints names only, never contents. Its only network test opens a connection to example.com and to 1.1.1.1 and sends nothing. On the machine I built this on it found 28 things on 2026-12-01, among them the SSH keys behind the ssh-agent, Docker, both D-Bus buses, 55 other daemon sockets (on 2026-12-01), and Claude, Codex and GitHub logins.

## What the box blocks

Every row is backed by a test in `test/box.test.mjs`, which plants fake secrets in a throwaway home and runs on every push. For each protection I also checked that turning it off makes its test fail.

| Inside the box | |
|---|---|
| SSH keys, npm, GitHub, cloud, Docker, Cargo and PyPI credentials, GPG, Claude and Codex logins, browser profiles, Slack, Discord, keyrings | hidden. Your home is replaced by an empty per-project home |
| ssh-agent, Docker, D-Bus (session and system), and every other unix socket under `/run`, `/tmp`, `/var/tmp` and `/dev/shm` | absent, with or without `--offline` |
| services listening on your localhost (databases, dev tools, local AI proxies), abstract unix sockets, this machine's other addresses, and containers or anything else on its other networks (Docker bridges, VPNs) | unreachable when `passt` is installed: the box gets its own network from pasta. `--localhost 5432` lets one port through. Without passt, hazbox says so once. If passt is installed but can't start, hazbox warns on every run and `hazbox check` shows the fix |
| other sites, through a tunnel to an allowed one | refused when the TLS handshake names a different site, names none, or hides it. On port 80 the `Host` header is always the allowed site's. See Limits for what this can't catch |
| secret env vars | removed. Only a short allowlist passes, plus anything you add with `--env NAME`. Values you pass are never put on a command line, where other users on the machine could read them |
| other processes and their env, including the sandbox helper's own | invisible (separate PID namespace, helper starts with an empty env) |
| open files and sockets the calling program left open (editors, agents, terminal multiplexers, CI runners) | replaced with `/dev/null` before the command starts. stdin, stdout and stderr pass through as they are |
| your other projects | invisible |
| `.git` | read-only. Code inside can't plant a hook, a `core.fsmonitor` command or a `commondir` redirect, and can't rename or replace `.git`. A git command that tries to write says so and points to `--git-write` |
| git metadata planted by an earlier run (`core.worktree`, a `.git` file pointing at another repo) | can't widen the next run. hazbox reads the project and its git dirs from disk instead of asking git, and refuses pointers that aren't this project's worktree or submodule |
| the kernel session keyring, and typing into your terminal (`TIOCSTI`, `TIOCLINUX`) | blocked by a seccomp filter. The names of your keys (`/proc/keys`) are hidden too. The filter exists for x86-64 and arm64; on other CPUs hazbox refuses to run |
| Node, Python, Rust, Go, Blood and other toolchains in your home | read-only, so nothing can replace a CLI you later run outside. uv's credential store isn't mounted |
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
| your home, `~/.ssh`, `~/.config` and other credential folders, toolchain folders such as `~/.opencode/bin` or `~/.nvm/versions`, system folders, `/tmp` and `/var/tmp` themselves | refused as a project, also when the project is one of them under another name: hazbox compares folders by what they are on disk, so a symlink, other letter case on macOS or a whole credential folder linked into a dotfiles repo doesn't get around it. An empty folder works as is (for scaffolders). A folder with files but no git repo or project file needs `--here` |

## Compared with other sandboxes

Measured with `scripts/compare.sh` on Ubuntu 26.04, kernel 7.0, on 2026-12-29. Run it on your machine to check.

| | exposed |
|---|---|
| no sandbox | 29 |
| **hazbox 1.3.0** | **0** (the network reaches only the allowed sites) |
| nono 0.84.0, `run --allow . --read <node>` | 7: secret env vars, ssh-agent, Docker, D-Bus session, D-Bus system bus, localhost services, network |
| srt 0.0.84 (Anthropic sandbox-runtime), default settings | did not start here, so this says nothing about what it blocks. Ubuntu's AppArmor user-namespace restriction blocks its seccomp helper |

nono has flags and profiles that close some of these; the row shows what you get without them. nono starts faster: a command that does nothing took 78 ms in it, 102 ms with `--allow-domain`, and 162 ms in hazbox (medians of 24 runs, same day). It also needed `--read` for an fnm-installed Node before it would start. I confirmed the gaps of nono 0.82.0 with real calls on 2026-12-01: the Docker API answered, `ssh-add -l` listed the keys, and the token was in the environment.

## Speed

hazbox adds a fixed cost to each command: about 0.16 s on my laptop, of which roughly 50 ms is pasta setting up the box's network and 25 ms is Node starting. On anything that runs longer than a few seconds it's noise.

Measured with `scripts/bench.mjs` (median of alternating bare and boxed runs) on a laptop with an i7-8650U in its balanced power profile, Ubuntu 26.04, Node 22.17.1, bwrap 0.11.1, passt 2026-01-20. The first two rows are from 2026-12-29, the build from 2026-12-01 with an older, slower hazbox:

| command | bare | hazbox |
|---|---|---|
| `node -e 0` | 30 ms | 190 ms |
| `npm --version` | 107 ms | 274 ms |
| `npm run build` (new Vite + React app) | 1.08 s | 1.16 s |

The first install in a project takes as long as it does without hazbox. The box reads your npm cache through an overlay, and anything it writes goes to a separate layer for that project, so your cache and other projects never see it. Three rounds of `npm ci` in a fresh project took 17.1 to 17.6 s boxed and 17.4 to 19.5 s bare. Without the overlay the first install took 58 s, because the box started with an empty cache. The overlay needs bwrap 0.10 or newer. Ubuntu 22.04 and 24.04 ship older versions, so there the first install in each project downloads everything once.

Packages the box downloads stay in that project's layer, never in your real cache, so a second project downloads them again. Sharing them would let one project plant packages another one installs. `hazbox prune` cleans up.

pnpm's store works the same way. Measured once each on the same laptop, installing 151 packages from a lockfile with a warm store took 3.3 s in a new project and 1.3 s after that, against 1.0 s bare. Before the overlay, the first boxed install downloaded everything and took 59 s.

## Compatibility

I ran install, typecheck, lint, test and build for 9 of my own projects inside the box with `scripts/real-projects.sh`: 4 Vite + React apps, 2 Next.js sites and 3 TypeScript projects, one of them on pnpm. On the latest run (2026-12-01, with pasta networking), 28 of 30 steps passed. The other 2 failed the same way outside the box. One test suite has a test that already fails (6144 pass and 1 fails, in and out of the box), and one project has no ESLint config. No step failed only in the box.

## Blood

hazbox runs the [Blood](https://github.com/anomalyco/blood) you installed in `~/.blood`, read-only. Its packages come from GitHub, which is on the default list. If a project pins a compiler version you don't have, or you want to update, run `blood update` or `blood toolchain` outside the box: inside, `~/.blood` can't change.

## Coding agents

Claude Code 2.1.332 and Codex 0.172.0 both run in the box. I tested each on 2026-12-01 with a real model call. Codex talked to a Claude model through a local OpenAI-compatible proxy, since I had no OpenAI key to hand. Each ran shell commands, wrote a file in the project, and got "No such file or directory" for `~/.ssh`.

hazbox never reads, stores or forwards your agent login. The box can't see `~/.claude` or `~/.codex`, so an agent starts logged out, with its first-run setup screens. Your instructions and skills come along read-only (see the table above). You have two ways in:

- Pass a token yourself with `--env`. This is how I tested, with `hazbox --localhost 8317 --env ANTHROPIC_BASE_URL --env ANTHROPIC_AUTH_TOKEN claude` against a model proxy on my localhost. Code that runs during that command can read the token, so use one you can revoke.
- Log in inside the box. The login is saved in that project's box home, so you do it once per project. But every later run in that project can read it, a plain `hazbox npm install` included. I haven't tested logging in this way.

Turn off the agent's own sandbox. On Ubuntu 26.04, AppArmor stops a bubblewrap sandbox from starting inside another one, so Codex refuses to run commands until you use `--dangerously-bypass-approvals-and-sandbox`. hazbox is the sandbox there. Claude Code's sandbox is off by default.

## Several agents at once

Each worker runs as its own `hazbox <command>`, and the exit code, stdout and stderr pass through unchanged, with or without a terminal. A worker killed by a signal exits with 128 plus the signal number. On SIGTERM, hazbox passes the signal on and kills the box 5 s later if the worker ignores it. hazbox's own refusals exit with 2 and print a line starting with `hazbox:`.

For parallel agents on one repo, give each a git worktree beside the main checkout, not inside it:

```sh
git worktree add ../app-agent-1 -b agent-1
cd ../app-agent-1 && hazbox --git-write claude
```

Things to know:

- **`--here` boxes exactly the folder you're in**, even inside a bigger project, so a worker can get one subfolder. Code in the box can make that folder a git repo of its own (`git init`) with a config that runs commands, which git outside then runs in that folder, as with any nested repo (see Limits). Collect a worker's results with git from the parent repo, not inside the folder. Only that folder is writable. Under your home the rest of the project is hidden too. Outside your home (say `/srv/repo/sub`), the box can still read the parent `/srv/repo`, as any program can read folders there.
- **Boxes of one project share its box home** (`~/.local/share/hazbox/projects/<hash>`), so two workers in the same folder see each other's caches and agent logins. Separate worktrees are separate projects.
- **A box doesn't start while a box for a folder containing its project is running**, or, with `--git-write`, while a box that can write its git dir is running. Code in the first box could otherwise swap the second box's folders for links while it starts. So don't nest worktrees inside the main checkout, and don't run `--git-write` in the main checkout next to worktree workers.
- **Worktrees share their branches.** With `--git-write`, a worker can move any branch of the repo, not just its own, as git allows any worktree to.
- **Each blocked site is printed once on stderr**, as a line starting with `hazbox: blocked a connection to`.
- **Install it rather than call it through npx.** On my laptop `npx -y hazbox@1.1.0 --version` took 918 ms against 90 ms for the installed command (medians of 7 runs, 2026-12-02), and that difference comes with every call. Through npx, `--events-fd` can't work either: npm hands the program only stdin, stdout and stderr, so fd 3 never reaches hazbox, which refuses it. Use `--events-id` there.
- **A box can't start another box.** hazbox says so and exits with 2. On Linux it knows from a mount the box can't remove. On macOS it goes by the `HAZBOX` variable, which code in the box can unset.

For an orchestrator:

- **`--events-fd 3`** writes what hazbox does to an fd you opened, one JSON object per line, separate from the worker's own output: `hazbox --events-fd 3 npm test 3>~/events.jsonl`, or a pipe from your orchestrator. Put that file outside the project: inside it, code in the box can rename or rewrite it. **`--events-id worker-1`** writes to `~/.local/share/hazbox/events/worker-1.jsonl` instead. Neither is a path a box can reach: the box never gets the fd, and it can't see hazbox's state. Events are `start` (project; network `allowed`, `unenforced`, `open`, `none`, or `localhost` with the ports), `blocked` (host, port, reason; each site once, then `more: true` past 50, so code in the box can fill the 50 with names of its own; treat them as a hint, not a full record), `error` (hazbox refused to run; nothing ran) and `exit` (the command's exit code). Each line has `time` and `pid`, so several runs can share one stream. Mistakes in hazbox's own arguments aren't logged. One gap: if hazbox refuses at the last moment inside the box (a mount changed while it was set up), the log shows `start` and then `exit` 125, the same as a command that exits 125. The message on stderr tells them apart.
- **`--allow-only a.com,b.com`** gives a worker exactly those sites instead of the default list plus them. It refuses to run where the limit can't be enforced (Linux without a working passt), and together with `--allow`, `--open-net` or `--offline`. With `hazbox x`, the list needs `registry.npmjs.org`, since npx downloads the package in the box.
- **`--offline --localhost 7000`** gives a worker no internet, only that TCP port on your localhost over IPv4, such as the orchestrator's own API (Linux needs pasta for this).
- **`hazbox check --json`** exits 1 if anything is exposed and 0 if nothing is.

## Limits

Read these before you trust it.

- **Programs installed as snaps don't run in the box** (Antigravity's `agy` on Ubuntu, for one). A snap starts through `snap-confine`, which needs root and the snap daemon, and the box allows neither. Install the tool another way if the vendor offers one.
- **The folder you run hazbox in is the grant.** hazbox boxes it, or the project it's in (and says so when that isn't the folder itself), and the box gets everything that folder holds. A handful of folders are refused outright (see the table), but no list can know every place your secrets live. If `~/.ssh/id_ed25519` or `~/.bashrc` is a symlink to a file in your dotfiles repo, boxing that repo gives the box that key and that rc file. Box projects, not folders that hold your configuration.
- **Allowed sites can still carry data out.** The default list holds sites that accept uploads: code with its own npm or GitHub account could publish or push the project's files, `.env` included, there. Every `--allow` widens this, and `--open-net` removes it.
- **Some allowed sites can be used to reach other sites on the same CDN.** hazbox's proxy checks the name a tunnel is opened for and the site name in the TLS handshake inside it. It can't see the `Host` header, which is encrypted, and some CDNs go by that one. I asked each default site for another customer's site this way on 2026-12-29. Sites on Fastly (`pypi.org`, `files.pythonhosted.org`, `crates.io` and its subdomains, `static.rust-lang.org`, `rubygems.org`, `raw.githubusercontent.com`) and Google (`proxy.golang.org`, `sum.golang.org`, the font hosts, `generativelanguage.googleapis.com`) served it. Every Cloudflare-hosted site I tried refused with a 403, `registry.npmjs.org`, `registry.yarnpkg.com`, `api.anthropic.com` and `api.openai.com` among them. So `--allow-only registry.npmjs.org` closes this for an npm install, and `--offline` closes it for everything.
- **TLS that hides the site name is refused.** With Encrypted Client Hello the proxy can't tell which site is asked for. Browsers send a dummy one, so Chrome in the box can't open https sites through the proxy. Port 443 also carries nothing but TLS. `--open-net` lifts both.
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

On macOS, hazbox uses the sandbox built into the system (`sandbox-exec`), so there's nothing to install. The kernel checks every file open, socket connect and system service lookup against a profile hazbox writes for the project. It checks the real path, so a symlink, a hard link or another path to the same file (`/System/Volumes/Data/...`, `/.vol/...`) doesn't get around it.

What it blocks, each with a test that runs on GitHub's macOS 15 machines, Apple Silicon and Intel:

- **Your home, other users' homes, mounted drives and the shared temp folders**, names and contents. The box gets its own home and temp folder per project, as on Linux.
- **Writes anywhere except the project and the box's own home.** Toolchains in your home (nvm, `~/.cargo/bin` and the like) run but can't be changed.
- **The keychain, the clipboard, app preferences (`defaults`), Spotlight, and starting programs outside the box** with `open`, `launchctl` or Apple Events.
- **Typing into your terminal.** The box runs in a session of its own, so it can't push keystrokes into your shell or open `/dev/tty`; it still reads and writes the terminal as usual.
- **The network**, as on Linux: only the allowed sites, through hazbox's proxy. Unix sockets (ssh-agent, Docker) and your localhost are blocked, except ports you pass with `--localhost`.
- **Signals to your other processes**, secret env vars, and `.git` writes (`--git-write` works as on Linux).
- **The box ends with hazbox**, even if hazbox is killed with SIGKILL.

Where it's weaker than Linux:

- **File names elsewhere on the system are visible**, outside your home and the other blocked folders: `/Applications`, `/opt/homebrew` and the like, read-only, as for any program.
- **Your other processes are visible** (`ps`), though the box can't signal them or read their environment.
- **With `--open-net`, a server on your machine that listens on all interfaces is reachable** through your machine's network address. macOS can block only localhost by address; on Linux, pasta blocks every address of the machine.
- **A process in the box that starts a session of its own survives hazbox.** It stays inside the sandbox, but a server it started keeps serving the project's files until you stop it.
- **Programs that open `/dev/tty`**, such as ssh or gpg asking for a passphrase, can't in the box.
- **The box doesn't read your npm cache.** Its npm cache starts empty in each project's box home, so the first install there downloads everything. pnpm's store under `~/Library/pnpm` is readable, as on Linux.
- **Agents don't get your instructions and skills** (`~/.claude/CLAUDE.md` and the rest); Linux mounts them read-only. Logging an agent in inside the box is untested on macOS.
- **Apple has marked `sandbox-exec` deprecated** for years. It still ships in current macOS and the tests run on every change, but Apple could change it.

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
