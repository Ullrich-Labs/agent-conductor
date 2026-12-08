# First Codex trial decision

**Risk (starts ONLY at Approval 3, the live run):** it uses the same subscription
as the Sol coding worker and Astra reviewer on every project; a restriction
would stop all of that work. Today's approval (Approval 1) does not contact the
provider or touch the account.

**Decision now, yes or no.** Approve a rehearsal with a fake provider and fake
credentials. You may decline. This trial only affects whether another person
can run a batch using Codex on a computer they control.

If yes, name the **Trial Operator** now. Choose the person who looks after the
Linux computer that runs the test. Allow 60–90 minutes after setup and 15
minutes for any live trial. The operator will tell you how long any fixes
would take.
[Technical design](../design/cli-runtime.md#codex-first-provider-trial)

## Approval order

1. **Approval 1 now.** Approve the offline rehearsal only and name its operator.
2. **Rehearse.** Check that real Codex loads the intended conversation, see
   what it tries to send, and test cancellation. The Trial Operator first
   verifies that Codex and its commands cannot reach outside computers or
   look up their addresses. A private socket reaches only the fake provider on
   the same computer. If the operator cannot verify this, stop. Nothing runs.
   Expect the first rehearsal to fail the size check. Finding out how much
   space the instructions, tool details, and conversation history need is
   the point of the test. They are likely to exceed today's 8,192-byte limit.
3. **Approval 2.** Use the checklist below to agree on changes for a second
   offline rehearsal.
4. **Rehearse again** with the approved changes and fake credentials.
5. **Approval 3.** Use the live checklist after the second rehearsal passes.
   This is the allowance decision.

If the first rehearsal passes with no changes needed, skip to Approval 3.

If the second rehearsal fails, stop and make a new plan.

## Approval 2 checklist

These decisions apply to the offline setup. Use fake account details in the
rehearsal.

1. **Request format (Yes / No).** Approve the proposed contents and structure
   of the message Codex sends.
2. **Size limits (Yes / No).** Approve the proposed maximum amount of data per request.
3. **Routes (Yes / No).** Approve the proposed provider addresses and the
   actions the broker may send to each one.
4. **Allow forwarding the account header Codex requires (Yes / No).**
   The broker currently drops that header. If the live trial goes ahead, adding
   it will likely send account-identifying information to the provider. That
   raises the shared-account risk at Approval 3.

## Approval 3 checklist

Record a yes or no for each item. Every item except the refresh route needs a yes.

1. **Host and operator (Yes / No).** Approve the named Linux host and operator.
2. **Account (Yes / No).** Approve the named subscription for this trial.
3. **Repository (Yes / No).** Approve the throwaway copy and starting version.
   Work stays in that copy and you get a private report.
4. **Sending data (Yes / No).** Approve sending the instructions, tool
   descriptions, conversation history, and any repository text observed
   in rehearsal. Approval 2 sets the size limits. Commands Codex runs during
   the turn could send repository text to the provider.
5. **Model route (Yes / No).** Approve the verified model address.
6. **Refresh route (Yes / No).** Approve renewing the token at the verified
   address. A no still allows the trial if the current login has more than 60 seconds left.
7. **Allowance (Yes / No).** Approve one request attempt for one metered
   GPT-6.2 Sol turn at high effort and standard tier. Check allowance first.
8. **Account terms (Yes / No).** Accept the risk below.

The broker would use your subscription's OAuth login through an unofficial
client path. That may breach subscription terms or get your account flagged
or restricted. The provider has not confirmed this use is allowed. If that
happens, the operator stops the broker and tells you. Account recovery is
between you and provider support.

**Alternative.** Use a separate subscription for the trial. This removes the
shared-account risk and costs a separate plan.

## Run one approved turn

Resume the rehearsed session and ask for a fixed word. The proposed
512-token limit may spend the turn with no usable result at high effort.
The provider may reject the limit. Stop on any mismatch, refusal, boundary
failure or unclear outcome. Confirm cancellation or resolve the attempt.
Record the result, allowance change and cleanup.

Success requires records from the test computer showing which Codex process
sent the request and which exact saved conversation it loaded. It also
requires the expected word, a private report, and confirmed exit. A command
can use the same socket. Without that attribution, record **broker connectivity
only**.

**Glossary**

- **Broker** forwards approved requests. A **socket** is its local connection.
- **OAuth** grants account access. A **login token** is temporary proof of it.
- **Metered** means it uses allowance. **Standard tier** means regular priority.
- **Account headers** tell the provider which account to use.
- **Boundary failure** is unintended network or login access.
- **Attribution** proves which program and session sent the request.
- **Rehearsal** is a test run with a fake provider and fake credentials.
- **Saved session** is the conversation Codex loads to continue where it left off.
- **Refresh route** is the provider address used to renew an expiring login token.
- **Trial Operator** runs the test, checks its safeguards, and reports the result.
