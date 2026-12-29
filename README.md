# hazbox

Your packages and agents see the project. Nothing else.

Coding agents, `npx something`, a cloned repo's tests and every package you import run code from strangers with your full permissions. That code can read your SSH keys, your npm, GitHub and cloud tokens and your AI tool logins, and it can talk to Docker, which is root. hazbox runs the command in a box where only the project is there.

npm 12 stopped running dependencies' install scripts by default. That closes one door. The same package still runs when your app, your tests or your dev server imports it.

![An app imports a package with no install script, and the package grabs an SSH key, an npm token, AWS and GitHub logins and a token in the environment. The same app under hazbox gives it nothing.](https://raw.githubusercontent.com/MohibShaikh/hazbox/main/demo/demo.gif)

The secrets in the demo are fake and the demo package sends nothing. `demo/record.sh` rebuilds it.

## Try it

```sh
npx hazbox check                     # what can code running here reach? (Linux, macOS)

npm i -g hazbox                      # Node 18.17+
sudo apt install bubblewrap passt    # Linux only; dnf and pacman have both too
hazbox claude                        # log in once inside: your real login stays hidden
hazbox npm install
hazbox npm run dev
hazbox blood test                    # Blood packages from strangers, too
```

`hazbox check` prints names only, never contents. On my laptop it found 29 things. Inside the box it finds none.

To have your coding agent use hazbox on its own, give it [`skills/hazbox/SKILL.md`](skills/hazbox/SKILL.md): copy the folder into `~/.claude/skills/` for Claude Code or `~/.codex/skills/` for Codex. It tells the agent which commands to box, what to do when a site is blocked, and what never to work around.

## What the box blocks

- **Your home.** SSH keys, npm, GitHub and cloud tokens, Claude and Codex logins, browser profiles. The box gets an empty home of its own for each project.
- **Daemon sockets.** ssh-agent, Docker, D-Bus and every other socket under `/run` and `/tmp`.
- **The internet, except package registries, git hosts and the Anthropic and OpenAI APIs.** Anything else is blocked and named, with the flag that allows it: `--allow api.stripe.com`, or `--open-net` for everything. This stops ordinary uploads, not a determined attacker. See the limits.
- **Your localhost and Docker networks** (with passt installed on Linux). `--localhost 5432` lets one port through.
- **Secret env vars, other processes and your other projects.**
- **`.git` hooks and config.** `.git` is read-only; `--git-write` allows commits and keeps hooks and config read-only.
- **Typing into your terminal and reading your kernel keyring** on Linux, through a seccomp filter. On macOS, the keychain and clipboard.

Your dev server still opens in the browser. With bwrap 0.10 or newer, npm and pnpm read your warm cache, so installs aren't slower. Each command costs about 0.16 s.

Every item above has a test that plants fake secrets, and each test fails when its protection is removed. [The full list, the numbers and a comparison with other sandboxes →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md)

## Limits

- **Allowed sites can still carry data out.** Code with its own npm or GitHub account could publish or push the project's files, `.env` included, to one of them. Some allowed sites (PyPI, crates.io, RubyGems, GitHub raw files, Google's Go proxy and fonts) also share a CDN with strangers' sites, and code that knows the trick can reach those through them. For code you distrust, use `--offline`, or `--allow-only registry.npmjs.org` for an install.
- **Files inside the project are fair game**, including `.vscode/` settings and `.claude/settings.json` hooks that your tools run later.
- **On macOS the box hides a little less than on Linux.** It uses Apple's built-in sandbox: your other processes are visible (not their environment), and a process that starts its own session can outlive hazbox, still sandboxed. [The differences →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md#macos)
- **Linux on x86-64 or arm64, and macOS.** No Windows.
- **It is not a VM.** A kernel exploit gets out of it, as it gets out of any container.
- **A server in the box that listens on all interfaces is reachable from your network**, as it would be without hazbox.

[All the limits →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md#limits)

## License

MIT
