---
name: wiz-browser-webarena-research
description: Run a ServiceNow/webarena-verified benchmark task through wiz-browser (recording network.har and agent_response.json for deterministic offline evaluation), train approved Playbooks, or run Playbook-enabled verification. Research repository only; not part of the plugin. Use when asked to run a WebArena-Verified task (e.g. /wiz-browser-webarena-research 108), train Playbooks, or compare with/without Playbooks.
argument-hint: "[TASK_ID... | --sites SITE] [--out-dir DIR]"
allowed-tools: Read(.agents/skills/wiz-browser-webarena-research/references/*), Bash(node research/webarena.ts:*), Bash(node research/batch.ts:*), Bash(node research/train-playbooks.ts:*), AskUserQuestion
metadata:
  internal: true
---

# wiz-browser WebArena-Verified research run

Do not run tasks in this session, even one task named once: this session may hold memory or context that would leak into the run. For any task run (one task runs as a batch of one, `--tasks webarena/ID`), task discovery (`list`/`doctor`), batch `eval`/`report`, or an HTML report / `notes.json`, read `.agents/skills/wiz-browser-webarena-research/references/batch-ops.md` and follow it.

`research/batch.ts` starts each task's host with a plain MCP-only request (`Use wiz-browser. ...` with the task's intent, its start URL, a neutral instruction to check and use approved playbooks if available, and the shape of the answer) and places no skills in the run's directory, pinning the `wiz-browser` MCP server to `research/webarena-wiz-browser.ts mcp` so HAR recording, auto-login, and `wiz-browser.jsonl` run as an ordinary user uses wiz-browser MCP. **Never open or read** the WebArena dataset JSON (`state/webarena/*.json`) or `state/webarena/config.json`: the dataset holds every task's expected answer, and the config file may hold test-environment auto-login credentials.

WebArena's eval score is its `verify()` — the same ok/ng/pending verdict as `tasks/`'s `verify()`, judged from the eval result instead.

## Checking answers after scoring

To find out why a scored run failed, you may read that run's `DIR/ID/eval_result.json`, in this session and only after the run is scored. A session that runs a task still may not read it.

- A change is not shown to work by a task whose expected answer was used to design it, nor by a task of the same intent template (`intent_template_id` in `info`). Such a task still shows whether that task now passes, and still counts for regression checks and for later changes designed without its answer.
- When you read an answer, add a line to `.agents/skills/wiz-browser-webarena-research/references/studied-tasks.md`, and name the change there once one is made from it. When you report a score, count studied and unseen tasks apart.
- Put only general rules into `skills/`: no expected value, and no wording taken from a task.

## Playbook training and Playbook-enabled verification

- Run `train-playbooks.ts` and `batch.ts` from the repository root as background commands and wait for them; omit `--model` unless the user names one, and pass `--serial` / `--reset-serial` for mutating tasks as in `batch-ops.md`.
- When asked to train Playbooks (e.g. `0,11 学習させて`), run `node research/train-playbooks.ts --webarena 0,11 --out runs/train/NAME` (writes approved Playbooks to `research/playbooks/` by default; pass `--playbooks-out DIR` only if requested). Do not open or read the dataset JSON or config file in this session; `train-playbooks.ts` handles oracle extraction internally, so do not edit `studied-tasks.md` for training runs (trained Playbooks are only used when `--playbooks on|DIR` is passed and remain isolated from normal `--playbooks off` runs). Report `first_ok` / `oracle_ok` / `failed` and the output path.
- When asked to verify with trained Playbooks (e.g. `Playbookありで検証して`), run `node research/batch.ts --webarena 0,11 --playbooks on --out runs/webarena/NAME` (or `--playbooks DIR` for a custom directory) and report `VERIFY`.
- Normal runs omit `--playbooks` (default `off`).
- When asked to train and compare with/without Playbooks in one request on the same commit, write to a git-ignored directory (`--playbooks-out runs/train/NAME/playbooks`) so `cleanCommit` stays clean, then run `batch.ts` (`off`) and `batch.ts --playbooks runs/train/NAME/playbooks` on the same commit and model, and report the comparison (to evaluate with `--playbooks on`, the user must commit `research/playbooks/` first).
