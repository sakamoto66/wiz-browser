# Tasks whose expected answer was read

One line per task, with the change designed from its answer. No answers and no task wording here.

| Date | Task | Intent template | Change designed from the answer |
|---|---|---|---|
| 2026-12-13 | 2 | 279 | rank kinds by their totals |
| 2026-12-13 | 5 | 279 | rank kinds by their totals |
| 2026-12-13 | 6 | 279 | none yet |
| 2026-12-13 | 65 | 276 | a named status alone; "Nth most" counts distinct values |
| 2026-12-13 | 115 | 245 | none yet |
| 2026-12-13 | 130 | 1002 | `extract text --scroll` returns each line once |
| 2026-12-13 | 131 | 1002 | `extract text --scroll` returns each line once |
| 2026-12-13 | 185 | 368 | none yet |
| 2026-12-13 | 203 | 366 | none yet |
| 2026-12-13 | 204 | 366 | none yet |
| 2026-12-13 | 375 | 266 | none yet |
| 2026-12-13 | 423 | 237 | none yet |
| 2026-12-13 | 676 | 253 | none yet |
| 2026-12-13 | 677 | 253 | none yet |
| 2026-12-13 | 678 | 253 | none yet |
| 2026-12-13 | 679 | 253 | none yet |
| 2026-12-13 | 680 | 253 | none yet |
| 2026-12-13 | 706 | 268 | none yet |
| 2026-12-13 | 538 | 240 | an apartment or unit goes into the second street line |
| 2026-12-13 | 539 | 240 | an apartment or unit goes into the second street line |
| 2026-12-13 | 540 | 240 | an apartment or unit goes into the second street line |
| 2026-12-13 | 541 | 240 | an apartment or unit goes into the second street line |
| 2026-12-13 | 542 | 240 | an apartment or unit goes into the second street line |
| 2026-12-13 | 547 | 252 | none yet |
| 2026-12-13 | 548 | 252 | none yet |
| 2026-12-13 | 549 | 252 | none yet |
| 2026-12-13 | 550 | 252 | none yet |
| 2026-12-13 | 551 | 252 | none yet |
| 2026-12-13 | 571 | 165 | none yet |
| 2026-12-13 | 572 | 165 | none yet |
| 2026-12-13 | 573 | 165 | none yet |
| 2026-12-13 | 574 | 165 | none yet |
| 2026-12-13 | 575 | 165 | none yet |
| 2026-12-30 | 21 | 222 | none yet |
| 2026-12-30 | 47 | 197 | none yet |
| 2026-12-30 | 141 | 162 | none yet |
| 2026-12-30 | 279 | 204 | none yet |
| 2026-12-30 | 284 | 207 | none yet |
| 2026-12-30 | 319 | 160 | none yet |
| 2026-12-30 | 329 | 147 | none yet |
| 2026-12-30 | 368 | 188 | none yet |
| 2026-12-30 | 386 | 1355 | none yet |
| 2026-12-30 | 506 | 172 | none yet |
| 2026-12-30 | 528 | 154 | none yet |
| 2026-12-30 | 585 | 194 | none yet |
| 2026-12-30 | 689 | 163 | none yet |
| 2026-12-30 | 157 | 255 | none yet |
| 2026-12-30 | 491 | 280 | an alert's message reaches Jev and the host |
| 2026-12-30 | 694 | 256 | none yet |
| 2026-12-30 | 699 | 258 | none yet |
| 2026-12-30 | 772 | 246 | none yet |
| 2026-12-30 | 777 | 742 | read_list does not finish a goal that asks for a change |
| 2026-12-30 | 409 | 23 | none yet |
| 2026-12-30 | 595 | 4 | none yet |
| 2026-12-30 | 600 | 3765 | none yet |
| 2026-12-30 | 605 | 5 | none yet |
| 2026-12-30 | 610 | 9 | none yet |
| 2026-12-30 | 625 | 13 | ask once before posting a form whose quoted body is still empty |
| 2026-12-30 | 630 | 15 | ask once before posting a form whose quoted body is still empty |
| 2026-12-30 | 635 | 6100 | ask once before posting a form whose quoted body is still empty |
| 2026-12-30 | 640 | 16 | ask once before posting a form whose quoted body is still empty |
| 2026-12-30 | 714 | 24 | none yet |
| 2026-12-30 | 719 | 25 | none yet |
| 2026-12-30 | 102 | 349 | none yet |
| 2026-12-30 | 259 | 312 | none yet |
| 2026-12-30 | 411 | 355 | none yet |
| 2026-12-30 | 431 | 145 | none yet |
| 2026-12-30 | 446 | 999 | none yet |
| 2026-12-30 | 475 | 292 | none yet |
| 2026-12-30 | 481 | 294 | none yet |
| 2026-12-30 | 661 | 328 | none yet |
| 2026-12-30 | 747 | 2100 | none yet |

## Left out of improvement targets

A task whose grader looks impossible to satisfy through the browser. Do not pick it for runs that look for changes to make, and count it apart when reporting a score.

| Date | Task | Reason |
|---|---|---|
| 2026-12-13 | 423 | the network check asks for a GET with a request body on the save URL, which a normal page action does not send (read from `eval_result.json` and the evaluator code; not tried by saving) |
| 2026-12-13 | 676 | the expected event is the grid's XHR, but for a NAVIGATE task with an expected GET the evaluator looks only at the last document navigation (read from `eval_result.json` and the evaluator code; 0 successes in 3 runs each) |
| 2026-12-13 | 677 | the expected event is the grid's XHR, but for a NAVIGATE task with an expected GET the evaluator looks only at the last document navigation (read from `eval_result.json` and the evaluator code; 0 successes in 3 runs each) |
| 2026-12-13 | 678 | the expected event is the grid's XHR, but for a NAVIGATE task with an expected GET the evaluator looks only at the last document navigation (read from `eval_result.json` and the evaluator code; 0 successes in 3 runs each) |
| 2026-12-13 | 679 | the expected event is the grid's XHR, but for a NAVIGATE task with an expected GET the evaluator looks only at the last document navigation (read from `eval_result.json` and the evaluator code; 0 successes in 3 runs each) |
| 2026-12-13 | 680 | the expected event is the grid's XHR, but for a NAVIGATE task with an expected GET the evaluator looks only at the last document navigation (read from `eval_result.json` and the evaluator code; 0 successes in 3 runs each) |
