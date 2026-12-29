# Work through issues with T3 Code

T3 Code loads two workflow files from this repository:

- `workflows/batch.ts` looks for open issues labeled `next` in your listed projects every five minutes, plans them,
  asks its questions and takes each issue to a merged pull request.
- `workflows/usage.ts` refreshes the [agent usage page](agent-usage.md) at 06:00. Its `weekly`
  workflow checks for Monday at 07:00 and reports on the previous full UTC week.

## Set up

1. In T3 Code, turn on **Settings → Labs → Workflows**.
2. Clone this repository to the folder named in `PROJECT` at the top of `workflows/usage.ts`.
   `gh` must be signed in with permission to push, open pull requests and merge.
3. [Add at least one project](#add-a-project).
4. Copy the files. T3 Code loads them within seconds.

```sh
cp workflows/*.ts ~/.t3/workflows/
```

Copy them again after a change, when `t3 workflow list` shows no batch or ticket in progress. Until then leave the
folder alone: adding or removing any file in it can start a running check again. This step stays
manual on purpose, so an agent that changes a workflow cannot change the one that is running it. Raise the
`version` of a workflow when its steps change.

Edit the `.tmpl` files and render them with `node scripts/dev/brand.mjs`.

## Add a project

New or existing, a project needs:

- A GitHub repository with the default branch `main`.
- One command that runs all checks, and GitHub Actions that run it on every pull request. Without checks on GitHub,
  the workflow opens the pull request and stops, unless the project has [its own gate](#checks-on-your-own-machine).
- An `AGENTS.md` that tells an agent what it cannot see in the code.
- The issue label `next`. Turn on **Automatically delete head branches** in the repository settings, because a
  ticket started again continues from a branch that is left over.
- A clone on the workflow server, added as a T3 Code project.

Then add it to `~/.config/ticket-workflow/projects.json` on the workflow server. The next check reads the file, so
there is nothing to restart. The list is private: keep it out of this repository.

```json
[
  { "project": "/absolute/path/to/clone", "check": "npm run check" },
  { "project": "/absolute/path/to/another", "check": "make check", "beforePush": "node scripts/privacy.mjs" }
]
```

`beforePush` is optional. It must pass before anything leaves the server, for example a scan for private data in a
public repository. If a project cannot be read, `t3 workflow list` shows a stopped batch with the reason and the
other projects continue. For the usage page, see [agent usage](agent-usage.md).

### Checks on your own machine

Add `gate` when a project's checks run on your own machine and not on GitHub:

```json
{ "project": "/absolute/path/to/clone", "check": "make quick-check", "gate": "make gate" }
```

The workflow puts the ticket on top of the current `main`, pushes its branch, opens the pull request and runs `gate` in
the worktree of the ticket. The command checks the pushed commit (`HEAD`), exits with 0 only when everything passed, and
prints the reason for a failure last. It may run for a long time, and it has to cope with being started again after a
restart of the server.

When it passes, the workflow pushes exactly that commit to `main`, without force. One ticket per repository is checked
and merged at a time. If the command also reports a commit status to GitHub, require that status on `main`. Then
GitHub refuses a commit that was not checked. The workflow updates a ticket branch with a rebase and a forced push, so
do not add commits to it yourself.

Start with one small ticket before you label several.

### A helper server

The workflow server builds two tickets at a time. Add `helper` to build two more on a second server:

```json
{ "project": "/absolute/path/to/clone", "check": "npm run check",
  "helper": { "environment": "<id>", "ssh": "<ssh name>", "project": "/absolute/path/on/the/helper", "check": "npm run check" } }
```

- `environment` is the id from `t3 environment list` on the workflow server. Link the helper there with full access first.
- `ssh` must work from the workflow server without a password. The helper needs a clone, Claude Code, Codex, and `gh`
  signed in with permission to push.
- `cleanup` is optional. It runs in the ticket's folder on the helper after the merge, for example to remove containers.

The server is chosen when a ticket starts. The workflow server comes first, and the helper gets a ticket only while two
others are in progress. If the helper is unreachable or its agent fails, the workflow server builds the ticket.
Reviews and repairs run where the ticket was built. The `gate` and the merge order stay with the workflow server.
Add the helper to the [usage collector](agent-usage.md) as well, so its agents are counted.

## Use

- Label issues `next`, then answer the questions and choose Start under **Workflows → Needs you**.
- A paused run keeps its finished steps. Fix the cause, then run `t3 workflow resume <run>`.
- Risky and large tickets get one review by a model from another family than the builder. If that review fails, for
  example because its plan is used up, a fresh Claude agent reviews instead.
- Changes merge through the project's `gate` or the GitHub merge queue if it has one, otherwise directly with the repository's
  default merge method once the checks passed together with the current `main`. The workflow repairs a conflict with
  `main`, tries again when a check fails in the queue, and asks after three tries. A ticket started again continues from its unmerged branch.
- For a bug caused by an earlier ticket, use the label `bug` and add a line `Caused by #<number>`. The usage page
  counts it.
- Start `weekly` by hand with `t3 workflow start weekly --key <new-key>`. Add
  `--input '{"week":"2026-02-02"}'` to regenerate the week starting on that UTC Monday.
  The report step needs Claude Code on the workflow server's PATH with access to Opus.
  If a step fails, the run shows the error and the page still shows the last published report.

## Compare builder setups

List two entries in `BUILDERS` in `workflows/batch.ts.tmpl`, render, and install using the steps above.
The batch assigns eligible tickets by hashing the repository and issue number after planning.
With the same ordered list and risk assessment, a restarted ticket gets the same setup.
Risky tickets use the first entry and stay out of the comparison.

To change the comparison, replace an entry after the current tickets are finished.
To end it, leave one entry. The usage page keeps results for previous pairs.
Each ticket counts once across its compared runs. Repairs and builder turn costs include those runs.
For an unmerged ticket, the latest run determines whether it counts as stopped or failed.
