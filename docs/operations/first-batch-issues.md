# First batch issue drafts

Copy each title and body into its own GitHub issue. Apply the two listed labels
through GitHub's label picker. The [task source](../design/task-source-notes.md)
reads the labels for size and risk.

## Honor the requested destination on the sign-in page

Labels `size:xs` and `risk:low`.

When an already signed-in browser opens the sign-in page, redirect to the
requested screen. Limit this change to the sign-in page redirect.

### Acceptance checks

- With a valid session, `/sign-in?next=/settings` redirects to Settings and
  `/sign-in?next=/` redirects to Now.
- A missing or unsupported destination goes to Now. Cover an external URL and
  a network-path reference so only the two supported paths can be chosen.
- The signed-out sign-in form still returns users to their requested screen
  after signing in.

## Keep the 401 when HTML is explicitly unacceptable

Labels `size:xs` and `risk:low`.

Unauthenticated screen requests can redirect to the sign-in page when the
client accepts HTML. Apply the client's explicit HTML quality of zero when
choosing the response for Now and Settings.

### Acceptance checks

- Unauthenticated requests to `/` and `/settings` with
  `Accept: text/html;q=0` keep the existing empty 401 response and have no
  redirect location.
- Requests accepting HTML still redirect to the sign-in page with the expected
  destination. Requests for the protected JSON snapshots still return 401.

## Bind the browser test harness to IDs in the served sign-in page

Labels `size:s` and `risk:low`.

Build sign-in controls in the browser test harness from the HTML served by the
app, so the script, markup and tests agree on the element IDs. Keep the change
in the browser test harness and its tests.

### Acceptance checks

- The harness loads the actual sign-in HTML and script. A normal form submit
  exercises the session request and destination change.
- Renaming only the submit button ID in the served HTML makes the test fail.
  Cover that mismatch with a test that mutates the HTML fed to the harness.
- The unmodified page passes the same sign-in test.
