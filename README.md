# hazbox

Your packages and agents see the project. Nothing else.

Every `npm install`, `npx something` or coding agent runs code from strangers with your full permissions. That code can read your SSH keys, your npm, GitHub and cloud tokens and your AI tool logins, and it can talk to Docker, which is root. hazbox runs the command in a box where only the project is there.

![An install script grabs an SSH key, an npm token, AWS and GitHub logins and a token in the environment. The same install under hazbox finds nothing.](https://raw.githubusercontent.com/MohibShaikh/hazbox/main/demo/demo.gif)

The secrets in the demo are fake and the demo package sends nothing. `demo/record.sh` rebuilds it.

## Try it

```sh
npx hazbox check                     # what can code running here reach? (Linux, macOS)

npm i -g hazbox                      # Node 18.17+
sudo apt install bubblewrap passt    # Linux only; dnf and pacman have both too
hazbox npm install
hazbox npm run dev
hazbox claude                        # log in once inside: your real login stays hidden
```

`hazbox check` prints names only, never contents. On my laptop it found 29 things. Inside the box it finds none.

To have your coding agent use hazbox on its own, give it [`skills/hazbox/SKILL.md`](skills/hazbox/SKILL.md): copy the folder into `~/.claude/skills/` for Claude Code or `~/.codex/skills/` for Codex. It tells the agent which commands to box, what to do when a site is blocked, and what never to work around.

## What the box blocks

- **Your home.** SSH keys, npm, GitHub and cloud tokens, Claude and Codex logins, browser profiles. The box gets an empty home of its own for each project.
- **Daemon sockets.** ssh-agent, Docker, D-Bus and every other socket under `/run` and `/tmp`.
- **The internet, except package registries, git hosts and the Anthropic and OpenAI APIs.** Anything else is blocked and named, with the flag that allows it: `--allow api.stripe.com`, or `--open-net` for everything.
- **Your localhost and Docker networks** (with passt installed on Linux). `--localhost 5432` lets one port through.
- **Secret env vars, other processes and your other projects.**
- **`.git` hooks and config.** `.git` is read-only; `--git-write` allows commits and keeps hooks and config read-only.
- **Typing into your terminal and reading your kernel keyring** on Linux, through a seccomp filter. On macOS, the keychain and clipboard.

Your dev server still opens in the browser. With bwrap 0.10 or newer, npm and pnpm read your warm cache, so installs aren't slower. Each command costs about 0.15 to 0.2 s.

Every item above has a test that plants fake secrets, and each test fails when its protection is removed. [The full list, the numbers and a comparison with other sandboxes →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md)

## Limits

- **Allowed sites can still carry data out.** Code with its own npm or GitHub account could publish or push the project's files, `.env` included, to one of them. It can't send them to a server of its own.
- **Files inside the project are fair game**, including `.vscode/` settings and `.claude/settings.json` hooks that your tools run later.
- **On macOS the box hides a little less than on Linux.** It uses Apple's built-in sandbox: your other processes are visible (not their environment), and a process that starts its own session can outlive hazbox, still sandboxed. [The differences →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md#macos)
- **Linux on x86-64 or arm64, and macOS.** No Windows.
- **It is not a VM.** A kernel exploit gets out of it, as it gets out of any container.
- **A server in the box that listens on all interfaces is reachable from your network**, as it would be without hazbox.

[All the limits →](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md#limits)

## License

MIT
