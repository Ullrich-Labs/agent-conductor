# What “Needs you” means

Start with the safe default for the entry you see on **Now**. If a choice asks
you to confirm something outside the app, leave the entry open until you can
check it. **Hold the card** pauses new work on that card. To resume, use
**Release hold** on the card once its open entries are settled. The usual
attempt and fix-round limits still apply.

## Owner alerts

**Settings → Connections** shows whether owner alert delivery is on and lets
an admin test a configured ntfy topic. The test sends a sample notification.
Alerts link back to the signed-in board. If an entry stays open after its first
alert, the app sends one reminder after the usual wait interval. Acknowledging
or settling the entry stops its reminders.

Check **Insights** or **Settings** for queued, failed and unconfirmed alerts.
An overdue or failed delivery also opens an entry on **Now**. Use **Check
delivery** for an unconfirmed send. Use **Retry delivery** when the app knows
the previous send failed. **Retry alert (may send twice)** sends an unconfirmed
alert again. Use it when you accept that the original might still arrive.

## Starts and stops

### Past its deadline

The run is still open after its deadline or after a worker reminder failed.

- **Wait longer** (safe default) gives the worker more time.
- **Cancel and retry** asks the worker to stop and grants one extra attempt once the stop is confirmed.
- **Cancel and hold** asks the worker to stop and holds the card. Choose this if **Wait longer** is unavailable and you are unsure about another attempt.

### Start unclear

The app could not confirm whether the worker started.

The entry can stay open after a report confirms the worker started. When that happens, Now hides **It did not start: start again** because the worker may still be running.

- **Look again** (safe default) gives the app more time to find the run.
- **It did not start: start again** lets the app try again. Use it only after confirming in the worker tool that the original run never started.
- **Hold the card** pauses new work while the app checks the original run.

### Cancel unclear

The app asked the worker to stop but could not confirm it stopped.

- **Look again** (safe default) gives the app more time to confirm the stop and can resend the stop request if it failed.
- **Release after you confirm the worker stopped** closes the run and frees its slot. First confirm in the worker tool that the worker is no longer running.

### Runtime host needs attention

The worker tool answered with a different identity or could not find several known runs.

There is no button. Check that the app is connected to the right worker tool and
check the runs there before treating any worker as stopped.

## Failed work and limits

### Run failed

A run failed and the app needs your decision before trying again.

- **Retry** allows another attempt after you address the cause shown on the card.
- **Hold the card** (safe default if the cause is unclear) pauses new work while you investigate.
- **Drop the card** ends work on the card.

### Attempts used up

The run reached its attempt limit.

- **Allow one more attempt** (recommended on Now) gives that step one extra try.
- **Hold the card** is safer if you’re unsure why the attempts failed. It pauses new work while you investigate.
- **Drop the card** ends work on the card.

### Fix rounds used up

The card reached its limit for rounds of fixes.

- **Allow one more fix round** (recommended on Now) gives the worker another round to address the review.
- **Hold the card** is safer if you’re unsure why findings remain open. It pauses new work while you investigate.
- **Drop the card** ends work on the card.

## Work missing from GitHub

### Fix not published

The worker reported a fix, but the app could not verify it on the pull request by the deadline.

- **I published it, check again** gives the app more time to verify the fix. First confirm the fix commit has been pushed to the pull request.
- **Run the fix again** ends the wait and grants one extra attempt and one extra fix round.
- **Hold** (safe default if publication is uncertain) pauses new work while you check GitHub.
- **Review the current head** sends the commit now on the open pull request for review. Check in GitHub that it is the commit you want reviewed.

### Pull request not verified

The worker reported a pull request, but the app could not verify it and its reported commit by the deadline.

- **I published it, check again** gives the app more time to verify the work. First confirm the pull request is open on GitHub with the reported commit.
- **Run the work again** ends the wait and grants one extra work attempt.
- **Hold the card** (safe default if publication is uncertain) pauses new work while you check GitHub.
- **Review the current head** sends the commit now on the open pull request for review. Check in GitHub that it is the commit you want reviewed.

### Pull request head keeps changing

The latest commit on the pull request changed during three review starts or runs.

- **Try review again** lets the app try another review. Use it once the pull request is ready for review and pushes have settled.
- **Hold the card** (safe default while pushes continue) pauses new work.

## Pull requests and closed issues

### Ready to merge

The reviewer approved the pull request and the app is waiting for you to merge it.

- **Merge on GitHub** (safe default after checking) opens the pull request. Confirm its latest commit is the one that passed review and the required checks, then merge on GitHub.
- **Send back to the worker** asks for a fix using the note you enter.

### Pull request closed

The pull request was closed before it merged.

- **Drop the card** (safe default if the work was abandoned) ends work on the card.
- **Continue with a new pull request** lets the card use a replacement pull request from the same branch. Open the replacement on GitHub.

### Waiting for a pull request

The card is ready to merge but the app has no pull request to follow.

- **Open a pull request on GitHub** (safe default if the work should continue) opens GitHub when the link is available. Open the replacement from the branch with the reviewed commit and wait for the app to see it.
- **Drop the card** ends work on the card.

### Issue closed

The GitHub issue closed while work was in progress and the app had yet to see a pull request.

- **Wait for the pull request** (safe default) lets work in progress continue and lets the app pick up the pull request when it appears.
- **Drop the card** ends work on the card and asks any active workers on it to stop.

## Dependencies, servers and batches

### Blocked

A card this work depends on was dropped, or the cards would end up waiting on each other.

- **Remove the dependency** tells the app to stop waiting for every dropped dependency listed in the entry. Check each one first and choose this only if the work can proceed without them.
- **Drop the card** ends work on the card if it cannot proceed.

If the entry only reports a cycle, **Remove the dependency** closes it. The app already skipped the proposed dependency and keeps the card’s existing dependencies.

If you are unsure whether the work can proceed, the safe default is to leave the entry open.

### Cannot place

There is no eligible server for the next run.

- **Change settings** (safe default) opens Settings so you can check server availability and the rules for this run.
- **Hold the card** pauses new work while you sort out server capacity.

### Batch stuck

A running batch has unfinished cards and none can move forward.

There is no button. Start with the waiting reason listed for each card and
address the cause before changing the batch.

## Access, deliveries and reports

### Issue access

The app repeatedly failed to read the GitHub issue.

There is no button. Check that the issue still exists and restore the app’s read
access in GitHub if needed. The entry clears when access returns.

### Delivery unconfirmed

The app could not verify that a comment or a worker reminder arrived.

- **Acknowledge** (safe default after checking the destination) clears the entry without resending the message. Check the GitHub issue or worker tool before sending anything yourself.

### Label delivery unconfirmed

The app could not tell whether GitHub added or removed a label.

- **The label change applied** records the change as delivered and lets later changes to that label proceed.
- **The label change did not apply** discards that request and lets later changes to that label proceed.

Wait until the original request can no longer take effect, then check the label
on GitHub and choose what happened. Leave the entry open if you cannot tell.

### Report could not be applied

The app received a run report but could not use it after several tries.

- **Acknowledge** (safe default after checking the run) clears the entry without applying the report.

### Engine could not process work

The app could not process an update for a card or batch.

- **Acknowledge** (safe default after checking the card or batch) clears the entry without reprocessing the update.
