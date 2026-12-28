# agent-conductor

**A ticket workflow and usage page for coding agents, built on T3 Code.**

[T3 Code](https://github.com/pingdotgg/t3code) runs both parts:

- **A workflow that works through GitHub issues.** Label issues `next` in any project you list. One agent plans them and
  collects the questions that need a person. After you press Start, each issue is built by a fresh agent in its own worktree,
  checked by GitHub and merged. Failed checks get one repair, then the workflow asks you.
- **A private page about how you use agents.** It reads what T3 Code records on each of your servers and shows
  usage, typical time and tokens for each model and thinking level, ticket results and problems.

There is no service to run and no database server. T3 Code runs the workflows.

## Use it

- [Set up and use the workflow](docs/operations/workflow.md)
- [Collect agent usage and build the page](docs/operations/agent-usage.md)
- [Read-only server inventory](docs/operations/ssh-inventory.md) and
  [cleanup preview](docs/operations/cleanup-preview.md) for old worktrees and branches

## What is next

- A weekly report with one suggested improvement, and a check whether the last one helped.
- Similar tickets given to different models, to compare results and not only usage.

## Background

Until December 2026 this repository held a full application with its own scheduler, screens and sign-in.
It is kept under the tag `app-archive-2026-12-27`. The [decision register](docs/decisions.md) explains the change.

## Development

Use npm and Git with Node.js 22 (22.18 or later) or Node.js 24 and up.

```sh
npm ci
npm run check
```

`npm run check` runs lint, tests, the name check, the privacy scan and the append-only log check.
GitHub Actions runs the same gate on Node.js 22 and 24.

The privacy scan reads tracked and unignored working-tree files. It checks paths and UTF-8 text for
contact details, private host and path patterns, common credential formats and URLs outside the approved
public hosts. It checks the locally configured Git author's full name and machine host name when available.
Set `PRIVACY_DENYLIST` to newline-separated private names or hosts for additional coverage. Keep that list
outside the repository.

The product name is defined in [config/brand.json](config/brand.json). Run `node scripts/dev/brand.mjs` after
changing it or a `.tmpl` file. See [project logs](logs/README.md) for the append-only log format.

## Licence

[Apache-2.0](LICENSE).

<!-- Rendered by scripts/dev/brand.mjs from README.md.tmpl. Edit the .tmpl file, not this one. -->
