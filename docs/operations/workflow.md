# Work through issues with T3 Code

T3 Code runs two workflows from this repository:

- `workflows/batch.ts` picks up open issues labeled `next` every five minutes, plans them, asks its questions and
  takes each issue to a merged pull request.
- `workflows/usage.ts` refreshes the [agent usage page](agent-usage.md) every morning.

## Set up

1. In T3 Code, turn on **Settings → Labs → Workflows**.
2. Clone this repository to the folder named in `PROJECT` at the top of both files, and add it as a T3 Code project.
   `gh` must be signed in with permission to push, open pull requests and merge.
3. Create the issue label `next`.
4. Copy the files. T3 Code loads them within seconds.

```sh
cp workflows/*.ts ~/.t3/workflows/
```

Copy them again after a change, when `t3 workflow list` shows no batch or ticket in progress. This step stays
manual on purpose, so an agent that changes a workflow cannot change the one that is running it. Raise the
`version` of a workflow when its steps change.

Edit the `.tmpl` files and render them with `node scripts/dev/brand.mjs`.

## Use

- Label issues `next`, then answer the questions and choose Start under **Workflows → Needs you**.
- A paused run keeps its finished steps. Fix the cause, then run `t3 workflow resume <run>`.
- Changes merge through the GitHub merge queue. The workflow repairs a conflict with `main`, joins the queue again
  when a check fails there, and asks after three tries. A ticket started again continues from its unmerged branch.
- For a bug caused by an earlier ticket, use the label `bug` and add a line `Caused by #<number>`. The usage page
  counts it.
