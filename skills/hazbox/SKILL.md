---
name: hazbox
description: Run installs, npx and unfamiliar code through hazbox, a sandbox that sees only the project. Use before npm/pnpm/yarn/bun install, npx or dlx, or running scripts from a repo you didn't write, when hazbox is installed.
---

# hazbox

Code from strangers runs inside hazbox, where it sees the project and nothing
else: no SSH keys, no tokens, no other projects, and only a short list of
sites. Your job is to route that code through the box and to keep the box's
limits honest, not to work around them.

## What goes in the box

Prefix with `hazbox` anything that runs third-party code:

- installs: `hazbox npm install`, `hazbox pnpm add zod`, `hazbox bun install`
- project scripts you didn't write: `hazbox npm test`, `hazbox npm run build`,
  `hazbox npm run dev` (the dev server still opens at localhost)
- one-off CLIs: `hazbox x` instead of `npx`, see below

Reading files, editing code and `git status` don't need it. Use the installed
`hazbox`; through `npx -y hazbox` every call costs about 0.9 s more (measured:
918 ms against 90 ms).

## One-off CLIs: hazbox x

`hazbox x` shows who published a package before running it. You have no
terminal to answer its prompt, so look first, then run:

BAD:

```
npx create-vite@latest my-app
```

GOOD:

```
hazbox x --json create-vite
hazbox x -y create-vite my-app --template react-ts
```

Pass the CLI's own non-interactive flags (`--template` here): nothing in the
box can answer its questions either. Scaffolders start in an empty folder,
which hazbox accepts as a project.

Read `warnings` in the JSON. If it says the version is days old, the publisher
changed since the last version, or it runs install scripts, tell the user
before running it with `-y`.

## When a site is blocked

hazbox prints `hazbox: blocked a connection to HOST:PORT: ...`. Package
registries, git hosts and the Anthropic and OpenAI APIs are allowed already.

- If the task needs that host, rerun with `--allow HOST` (before the command):
  `hazbox --allow api.stripe.com npm test`.
- "it asked for X instead" means code opened a connection to an allowed site
  and used it to ask for another one. Normal tools don't do that. Stop and tell
  the user which command did it.
- Don't reach for `--open-net`: it opens the whole internet. Ask the user
  first.
- Don't add hosts to `~/.config/hazbox/allow` yourself. That file applies to
  every future run, so it is the user's call.

Other run options, all placed before the command:

- `--localhost 5432` lets the box reach one local service, such as a database.
- `--env DATABASE_URL` passes a variable by name. Never write
  `--env NAME=value`; hazbox refuses it, since values on a command line are
  visible to other users.
- `--offline` gives no network at all.
- `--here` boxes exactly the current folder, even inside a bigger project. Use
  it for a subfolder you were given, not to dodge a refusal.
- `--git-write` lets a command commit. Normally run git yourself, outside.

## When hazbox refuses

Exit code 2 means hazbox refused and nothing ran. Read the message:

- "doesn't look like a project": you are in the wrong folder. Pass `--here`
  only if this folder really is the project.
- "already inside a hazbox box": you are already boxed. Run the command
  directly.
- "bubblewrap can't create a sandbox": usually your own sandbox is on (Codex's,
  or Claude Code's sandbox mode), and boxes can't nest. Tell the user; hazbox
  is meant to replace that sandbox.
- Anything else: report the message to the user.

Never fall back to running the command without hazbox on your own. Say what
was refused and let the user decide.

## Not for the box

The box hides the user's credentials, so these run outside it, with the
user's go-ahead: `git push` over ssh, `gh`, cloud CLIs (`aws`, `gcloud`,
`kubectl`), and anything else that needs the user's own logins. Programs
installed as snaps don't start in the box at all.

## For orchestrators

`--events-id NAME` writes what hazbox did (start, blocked sites, refusal, exit
code) to `~/.local/share/hazbox/events/NAME.jsonl`, one JSON object per line
with `time` and `pid`. `--events-fd 3` writes to an fd you opened instead
(`3>~/ev.jsonl`, or a pipe), but only with the installed `hazbox`: npx passes
on only stdin, stdout and stderr.
