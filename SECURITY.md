# Security

## Report a way out

Please report it privately: [open a report](https://github.com/MohibShaikh/hazbox/security/advisories/new) on GitHub. Only you and I can see it. Say which system you're on, the hazbox version, and the smallest command that shows it. Please use fake secrets.

These count as holes:

- reading your home, another project, or a secret environment variable
- reaching Docker, ssh-agent, D-Bus or your localhost
- reaching a site that isn't allowed, other than through the shared CDNs listed in the limits
- changing anything outside the project, or git's hooks and config inside it
- getting out of the box

The [known limits](https://github.com/MohibShaikh/hazbox/blob/main/docs/DETAILS.md#limits) aren't holes, but tell me if one is worse than it says.

## Versions

Fixes go into the latest version only. `npm i -g hazbox` gets it.

hazbox hasn't had an independent audit yet. Every protection has a test that plants fake secrets and tries to reach them.
