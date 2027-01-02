---
name: diagnose-missed-plan
description: Diagnose why the auto battle planner did not find a line the user found by hand. Use when asked why a plan or line was not found, was rejected or was pruned, or to run `why` / `follow` on a plan diagnostic JSON.
---

# Diagnose a missed plan

## Input

A plan diagnostic JSON that includes the user's hand-built line. Ask for it if
it is not provided. These are the user's files: do not edit or commit them.

## Commands

Run from the repository root. Write options **without dashes**, because
PowerShell's `npm run` silently drops `--flags`.

```powershell
# 1. Replay: would the planner's rules accept the line? (no search)
npm run --silent why -- my-line.json

# 2. Follow: where does the search drop the line?
npm run --silent why -- my-line.json follow

# 3. Check later decisions from their recorded positions
npm run --silent why -- my-line.json steps
```

| Option | Effect |
| --- | --- |
| `safety=any\|no-death\|crit-safe` | Override the saved safety tier |
| `opponent=most-likely` | Only require survival against the AI's likeliest move |
| `opponent=<percent>` | Only require moves at or above this AI chance |
| `width=<1-10>` | Search width for `follow` |
| `nodes=<count>` | Search node budget for `follow` (default 3000) |

`follow` also prints the replay report first. To show only the search section:

```powershell
$out = npm run --silent why -- my-line.json follow
$out[($out.IndexOf(($out -like '=== Search*')[0]))..($out.Count - 1)]
```

## Order of work

1. Run the replay. A `FAILS` response is a rule rejection: report the turn,
   move and AI chance. To see whether strictness is the cause, compare
   `opponent=most-likely` or `safety=any`.
2. Run `follow`. Focus on the first decision that is not `kept`; later ones are
   often just never reached.
3. Read the reason before concluding anything:
   - *left out of the counter shortlist* or *beam*: a search limit cut it.
   - *node budget ran out*: the search stopped, so the line was not judged.
   - *rejected* or *unresolved*: a planner rule; check it against the replay.

Keep `nodes` small. On one 10-turn line, 3000 nodes took about 40 seconds, 8000
about 8 minutes, and a 30000 run was stopped before it finished.

## Limits to state in the answer

- A replay with no failures does not show the search would generate the line.
- `follow` is one pass at one safety tier with saved held items. The app also
  tries other widths, item loadouts and the `any` fallback.
- `steps` restarts the search at each recorded position; a decision not
  observed may be prevented by search limits rather than rejected. An
  unspecified move cannot be assessed. Each step has its own node budget.
- Only the player's moves and switches are compared, not opponent moves or HP.
- Neither command analyses team or item selection.

## Saved cases

Copy a diagnostic with a hand-built line to `missed-lines\`, then use
`npm run cases -- update` to record a baseline. `npm run cases` compares the
current planner at the saved safety tier; use a filename fragment to limit the
run. It tries normal widths and item trials but skips fallback tiers, and can
take many minutes. Do not update the baseline during a comparison unless the
user wants to accept the new results.

## Code

- `scripts/why.ts`: command line and output
- `server/engine/autoPlan/autoPlanReplay.ts`: replay
- `server/engine/autoPlan/autoPlanFollow.ts`: search observer; its notes are
  recorded in `autoPlanBattleSearch.ts` and `autoPlanTactical.ts`

If a reason is missing or looks wrong, add or correct the note where the search
drops the candidate. The observer must not change search results. Check with:

```powershell
npx vitest run server/engine/autoPlan
npx tsc -p tsconfig.server.json --noEmit
npx eslint server/engine/autoPlan scripts/why.ts
```
