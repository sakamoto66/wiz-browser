# Improving a playbook

The goal is a version that still succeeds with fewer host calls, smaller replies and fewer Jev calls. Change only the playbook. Using Jev more is not the goal: where `browser_act` is cheapest, keep it.

The purpose in `facts` limits what may change. For a UI test, keep every operation under test and add no URL shortcut; save tokens by getting `browser_do` through in one call (`type: "event"` for conditions on the way). If a result-only playbook exists for the same site, its facts are passed along too, so write in the test's `facts` not to open the result URL directly. If the file does not say the purpose, ask.

## One round

1. Count the cost of the current version. Run it once if there is no log.
   `browser_playbook(action: "runs", id: <playbook-id>)`, or `host: <host>` to include runs made before the playbook existed.
   `acts` (where `browser_act` was used), `stops` (where a run stopped) and `replans` (where the plan was corrected) are what to improve.
2. First see whether `skip` can narrow what is read. The log's `page` events list `regions`: look for one that is large and that no step uses. Put it in `skip` only if nothing a step presses, and no text a `done_when` or `checks` reads, is in it, on every page the run goes through.
3. For each remaining point take the cheapest fix that the purpose allows:
   - **URL**: if the state after an operation can be opened by URL, put `{param}` in `start_url`. Look at the result page's URL first.
   - **Wording of steps**: say in `steps` how to write the checklist (`done_when` decided by machine, such as `text:` or `url:`) and the `values`.
   - **Fixed `browser_act`**: where Jev does not get through, say in `steps` to use `browser_act` from the start. Name the target by label and position; element numbers change on every load.
4. Keep the approved version. `save` the change as a `draft` under another id and try it with `allow_draft: true`. Change one kind of thing at a time.
5. Compare: did it succeed (the checklist, and `browser_verify` with the playbook's `checks` before closing), how many calls, how large the replies, how many `jev_calls`.

Stop when a round brings no saving. Show only a version that kept succeeding and got cheaper, as a table of before and after, with the values you tried and did not try listed apart. After approval, ask which of the two ids to keep.

## Guards

- For a task that books, buys, sends or deletes, ask before every trial. A URL that changes state just by being opened (add to cart, unsubscribe) never goes in `start_url`.
- After `status: "uncertain"`, do not retry: close as `abandoned` and report.

## Gotchas

- `title` becomes the goal. A number in it, a `{param}` included, makes the field holding the value count as unspecified, and the run stops with `needs_value`.
- The first `browser_do` of a new session returns `needs_plan` even with a `checklist`, so two calls is the minimum.
- `browser_do` does not run the playbook's `checks` (the log says `verified: null`).
- The facts of other approved playbooks of the site are passed along. If an old one says the opposite, propose tidying it up.
- `steps` come back as the `done_when` of `suggested_items`, where nothing can judge them. Write the checklist yourself.
- Before a URL value becomes `{param}`, see that another value also shows up as applied on the page. Say in `facts` which values were not tried, and add a `done_when` that fails when one is ignored.
- Old logs did not record host calls and show `browser_do=0`. Do not compare call counts with them.
- URL query values are redacted in the logs. Take real URLs from the tool responses.
- Do not compare call counts alone. A `browser_do` reply is larger than a `browser_act` reply (about 8k against 3k characters on one site), and every stop returns another one.
- A field that sticks out below the window is not offered to Jev. A taller `viewport` can fix it, but one too tall can make Jev answer HTTP 400.
- `skip` removes elements as well as text; `focus` only reads a region first. A deeper `skip` or `focus` entry wins.
- A `url:` check that starts with `/` compares the path, otherwise the whole URL, both exactly. No partial match.
