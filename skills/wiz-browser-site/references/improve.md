# Improving a playbook

The goal is a version that still succeeds with fewer host calls, smaller replies and fewer Jev calls. Change only the playbook.

The purpose in `facts` limits what may change. For a UI test, keep every operation under test and add no URL shortcut; save tokens by getting `browser_do` through in 1 call cleanly. If a result-only playbook exists for the same site, its facts are passed along too, so write in the test's `facts` not to open the result URL directly. If the file does not say the purpose, ask.

## One round

1. Count the cost of the current version. Run it once if there is no log.
   `browser_playbook(action: "runs", id: <playbook-id>)`, or `host: <host>` to include runs made before the playbook existed.
   `stops` (where a run stopped) and `replans` (where the plan was corrected) are what to improve.
2. First see whether `skip` can narrow what is read. The log's `page` events list `regions`: look for one that is large and that no step uses. Put it in `skip` only if nothing a step presses, and no text a checkpoint reads, is in it, on every page the run goes through.
3. For each remaining point take the cheapest fix that the purpose allows:
   - **URL**: if the state after an operation can be opened by URL, put `{param}` in `start_url`. Look at the result page's URL first.
   - **Wording of `steps` & `facts`**: write clear, concise `steps` (injected into Jev as `plan.notes`) and `facts` (injected into `StepFacts.serviceFacts`), plus `checkpoint` steps with machine-verifiable `expect` (such as `text:`, `url:`, or `field:`).
4. Keep the approved version. `save` the change as a `draft` under another id and try it with `allow_draft: true`. Change one kind of thing at a time.
5. Compare: did it succeed (`browser_do` result and `browser_verify(playbook: ...)` before closing), how many calls, how large the replies, how many `jev_calls`.

Stop when a round brings no saving. Show only a version that kept succeeding and got cheaper, as a table of before and after, with the values you tried and did not try listed apart. After approval, ask which of the two ids to keep.

## Guards

- For a task that books, buys, sends or deletes, ask before every trial. A URL that changes state just by being opened (add to cart, unsubscribe) never goes in `start_url`.
- After `status: "uncertain"`, do not retry: close as `abandoned` and report.

## Gotchas

- `title` becomes the goal; pass any `{param}` values in `params` (or `values`) so fields do not stop with `needs_value`.
- `browser_do` runs immediately in 1 call, injecting the playbook's `facts` and `steps` directly into Jev.
- The playbook's checkpoints run only when `browser_do` is given `playbook`.
- The facts of other approved playbooks of the site are passed along. If an old one says the opposite, propose tidying it up.
- `steps` are injected as guidance notes for Jev; use checkpoints (in the playbook, inline on `browser_do`, or `expect` on `browser_verify`) for machine-verified completion.
- Before a URL value becomes `{param}`, see that another value also shows up as applied on the page. Say in `facts` which values were not tried, and add a checkpoint that fails when one is ignored.
- Old logs did not record host calls and show `browser_do=0`. Do not compare call counts with them.
- URL query values are redacted in the logs. Take real URLs from the tool responses.
- Do not compare call counts alone. Every stop returns another `browser_do` reply (about 8k characters on one site).
- A field that sticks out below the window is not offered to Jev. A taller `viewport` can fix it, but one too tall can make Jev answer HTTP 400.
- `skip` removes elements as well as text; `focus` only reads a region first. A deeper `skip` or `focus` entry wins.
- A `url:` check that starts with `/` compares the path (with the query or the fragment when the check has one), otherwise the whole URL, both exactly. No partial match.
