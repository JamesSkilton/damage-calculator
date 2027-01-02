# Auto Plan: how it works and how to evaluate changes

This describes the implementation in the current working tree, including
uncommitted planner changes. Auto Plan searches for a battle plan using the
information entered in the calculator. It is a bounded, heuristic search, not
an exhaustive solver or a guarantee of what will happen in the game.

## What goes into a plan

The battle planner sends the generation, field, player and opponent rosters,
active Pokémon, moves, AI profile, safety setting, search width and available
items to `buildFullAutoPlan`. It can also receive carried party condition, a
locked lead, a future trainer's roster for item lookahead, and entered actions
when continuing a battle. Pokémon in the Death box are excluded.

The UI defaults to **No deaths on any roll** and **Balanced (width 3)**. The
initial counter shortlist defaults to three candidates per opponent and the
full-width search budget defaults to 1,500 nodes; both can be changed in the
Auto plan dialog. The lower-level API defaults to `any` risk, width 3, three
counter candidates and 1,500 search nodes if those options are omitted.
The experimental **Search switches to counters** setting prioritizes potential
counters and possible intermediate switch-ins, including Pokémon that cannot
deal damage. It also retains safe switch-only states for a further pivot.
Chip damage remains available when needed to set up a counter. The setting
changes search order, not the safety rules or node budget; estimates do not
prove that a switch or move is safe, and the planner may still miss a line.
Accurate species, stats, HP, abilities, moves, items and field conditions matter:
the planner cannot account for information it was not given. An empty opponent
held-item slot means no item, not an unknown item.

## Search in brief

1. **Estimate matchups.** For every player/opponent pair, the planner estimates
   damaging moves using minimum damage rolls, move order and maximum incoming
   damage. One- and two-turn counter candidates are checked against selected
   responses with the battle simulator, including residual effects. These
   estimates form each opponent's "answer set"
   of Pokémon that appear able to defeat it safely. The opponent with the
   fewest answers is treated as the boss; ties prefer the later roster entry.
   Longer matchups and switch-in damage are estimates, not complete battle
   simulations. The full search simulates switches and continuations separately.
2. **Choose and expand battle states.** The whole-battle search first tries a
   configurable number of counter candidates per opponent, prioritizing safe
   one-hit, two-hit and longer answers. Under Allow risk, damaging candidates
   without a verified safe answer are also considered. The active Pokémon
   remains eligible, and if the shortlist does not produce a complete plan,
   the search expands to other candidates within the search budget. These
   pairwise estimates guide the search; actual lines must still be simulated
   with the selected safety setting. The search considers leads, staying in,
   switching and matchup continuations, carrying simulated HP,
   status, items, boosts and field state forward. A voluntary switch takes a
   turn and can receive an opponent move. When a switch changes the predicted
   opponent moves, it can also consider switching again to exploit the new
   prediction. Strict safety settings still check all responses they require;
   immunity to one predicted move alone does not certify a safe switch.
   After a KO, Run & Bun mode predicts the next opponent; otherwise the first
   remaining roster entry is used.
   A party is limited to six Pokémon.
3. **Search each matchup.** The tactical search simulates damaging moves,
   selected setup moves and supported status moves against opponent responses.
   It checks move priority and speed, Choice locks and first-turn restrictions
   such as Fake Out. A matchup search has a six-turn horizon; it can also
   offer up to two turns of safe chip before switching to another Pokémon.
   Some move sequences are pruned, so a viable line may not be found.
4. **Keep promising alternatives.** The whole-battle beam retains a limited
   number of distinct states. Its lexicographic cost prioritizes fewer party
   faints, then estimated faint probability rounded to the nearest percentage
   point, opponents with no safe answer, quality of the best answer, missing
   backups, backup quality, consumed items and turns.
   It estimates one party of at most six, retaining already committed members
   and greedily filling available slots to improve coverage; this is not an
   exhaustive team selection or a promise that the estimated answers can be
   used in sequence. Fast one-hit counters rank above slower one-hit and
   two-hit counters; longer estimated answers rank lower. A counter's HP and
   condition are carried forward when it is used again, rather than imposing
   a separate remaining-HP target. Wider searches also use an optimistic
   remaining-turn heuristic and retain
   some diversity between leads and active matchups. Completed wins are
   retained ahead of incomplete states.
5. **Try held-item assignments.** At the requested width, the planner can
   replan with alternative pre-battle item assignments, respecting shared bag
   and held-item stock when inventory is supplied. Without a bag it uses a
   generic shortlist and treats stock as unlimited. Item optimization is
   bounded and may use the next trainer's roster as lookahead. Bag items are
   not used as mid-battle healing. A conservative status pre-scan excludes
   unnecessary status-curing berries from new assignments when the relevant
   sources are known, while keeping existing items and uncertain cases.

The following is a simplified view; conditional continuations can recursively
run another whole-battle search, and complete candidates may be reported while
the search continues.

```mermaid
flowchart TD
    A["Start auto planner"] --> B["Choose safety tier and search width"]
    B --> X{"Item search at requested width?"}
    X -- Yes --> R["Rank items using isolated matchups"]
    R --> C["Estimate Pokémon matchups"]
    X -- No --> C
    C --> D["Choose leads and battle states"]
    D --> E["Search possible moves and switches"]
    E --> F["Predict opponent responses"]
    F --> G["Simulate turns and record battle state"]
    G --> H{"Responses need different plans?"}
    H -- Yes --> I["Search conditional continuations"]
    I --> J["Keep promising battle states"]
    H -- No --> J
    J --> K{"More states to explore?"}
    K -- Yes --> E
    K -- No --> L{"More item assignments to try?"}
    L -- Yes --> M["Choose another item assignment"]
    M --> C
    L -- No --> N{"More widths or fallback tier needed?"}
    N -- Yes --> B
    N -- No --> O["Return best plan found"]
```

The tactical ranking is separate from the whole-battle cost: it favors a KO,
then lower estimated faint probability, fewer consumed resources, fewer turns
and less opponent HP, in that order. Isolated item estimates still use
remaining HP when ranking item choices. Decision-trace `cost` values are
diagnostic scores for individual decisions; they are not
necessarily the complete ranking tuple.

### Search limits

The UI offers widths 1, 3 and 10. For width 3 the planner tries widths 1 and 3;
for width 10 it tries 1, 3 and 10, retaining the best result for the safety
tier. Each width gets a per-search node budget of `floor(configured budget /
number of widths)` at minimum, increasing in proportion to width up to the
configured budget for the requested width. This budget defaults to 1,500 and
can be increased in the dialog; higher values can substantially increase
search time. Conditional continuations share that search's budget,
with per-branch limits that reserve capacity for other lines.
Item trials are separate searches using the minimum per-width node budget.
When the roster exceeds the counter shortlist, the first pass can use up to
half of that search's node budget; an incomplete result is followed by an
expanded pass using the remaining budget, including any unused first-pass
nodes.
The planner reserves one trial per available move-type boosting item and
eligible Pokémon, in addition to `min(12, max(4, 2 * roster size))` replans
for other loadouts. A tactical
conditional-policy search also has a 500-node limit.
Results and notes can indicate when a budget was reached. Increasing width
changes both the retained states and the per-search budget, so it is not
necessarily strictly better or faster.

After the move-type booster trials, some item trials equip the same available
item on multiple empty slots, with healing items tried first; the rest explore individual assignments and their
combinations. These limits do not cover every possible loadout.

Individual trials use the existing isolated matchup simulations to prioritize
changes that improve completed matchups, estimated faint risk, turns or HP
relative to the current assignment. This can surface useful type boosters,
Choice items and healing or status berries earlier without excluding other
items. These estimates are not a substitute for the whole-battle search:
different trial ordering can change which combinations are reached before the
budget, and isolated scores can miss useful interactions between items.

The battle-planner worker evaluates independent item assignments in a pool of
up to two nested workers, capped by reported hardware concurrency while
reserving one logical processor for the coordinator. The baseline search and
each trial's battle search (including its conditional continuations) remain
serial. Assignments are enumerated before dispatch, and results,
decision-trace entries, progress completion and provisional improvements are
committed in their original order. Each trial keeps the existing minimum
per-width node budget; parallelism does not increase or redistribute it. Trial
cost and item-choice metadata is sent explicitly between workers, and generated
action IDs are namespaced per run and trial so conditional references remain
intact.

The synchronous `buildFullAutoPlan` API remains serial for existing callers.
When nested workers, sufficient reported hardware concurrency, or structured
cloning are unavailable, the battle-planner worker selects the serial path
before dispatching item trials and adds a fallback note to the result. Worker
execution errors fail the run rather than silently returning partial results.
For a fresh pool, small batches also stay serial when the estimated time saved
by parallel execution is below the measured worker-startup overhead.
Cancelling the planner terminates its coordinator worker and its nested trial
workers. Parallel searches use additional memory for the coordinator and each
worker's caches. The documented Node benchmarks exercise the synchronous API;
they are not browser measurements of this worker pool.

## Risk and opponent behavior

| UI setting | API value | Responses and survival |
| --- | --- | --- |
| Allow risk | `any` | Considers the highest-ranked opponent move and ties; damage-roll faints are allowed. |
| No deaths on any roll | `no-death` | Considers the top three ranked opponent moves and ties, rejecting lines where a considered damage roll faints a player Pokémon. Critical hits and other random effects can still cause a faint. |
| No deaths, even on crits | `crit-safe` | Considers all ranked legal opponent moves, critical hits, maximum multi-hit counts and conservative speed ties, with additional handling for some status and flinch effects. |

Opponent moves are ranked by the Run & Bun predictor when that profile is
enabled, otherwise by maximum calculated damage. Fake Out is excluded after
the opponent's first turn out. For strict settings, the planner can return a
conditional policy: follow the response corresponding to the opponent's move,
then its continuation. Different opponent responses may lead to different
battle states and need their own safe continuations.

The API tries less strict tiers if the requested tier finds no complete plan,
and reports the achieved tier for complete plans only. In generation 3 onward, an unspecified opponent
ability prevents certification of `crit-safe`, so that tier is skipped. The
battle-planner UI does **not** apply a fallback below the requested strict
setting; it reports the failure and offers the trace instead.

Even the strictest setting is only as comprehensive as the modeled moves,
effects and search. In particular, all moves are assumed to hit; accuracy is
not modeled. Sleep-inducing moves are not offered as player status options in
the tactical search, and player setup/status choices are restricted rather
than exhaustive. The estimated chance of a party faint is a model based on
damage rolls and critical hits, not a measured real-world probability; HP
distributions are bounded and approximated. Treat "guaranteed" and "zero risk"
as statements within these assumptions, not as guarantees about the game.

## Starting, continuing and reading results

**Auto plan battle** replaces the entered plan after confirmation. **Plan from
here** retains entered actions and plans the remainder; finish the current turn
first. Continuation can either keep the current team and items or allow party
additions and item changes from that point. The safety setting applies to the
remaining fight, not retrospectively to entered actions.

The result includes actions, lead and item changes, outcome (`guaranteed-ko`,
`risky-ko` or `no-ko`), turns, notes, estimated faint probability, and where
available a matchup matrix, answer sets, risk sources, decision trace and
conditional responses. A `no-ko` result, a lower achieved safety tier, or a
budget warning is not proof that no better plan exists. Inspect the simulated
actions and conditional responses rather than relying on the headline alone.
Incomplete whole-battle results report the remaining opponent IDs and do not
claim an achieved safety tier.

The UI searches in a worker and refuses to apply a result if the battle or plan
changed during the search. When a complete candidate is found, the UI can show
it as a provisional plan while the search continues. It is not applied until
the search finishes, and its displayed safety tier may be less strict than the
requested tier. To send a reproducible case, open **Share plan
summary**, optionally select **Include full search trace and conditional
responses**, then select **Generate summary** and **Copy summary**. The summary
includes the current battle and plan alongside the last auto-plan attempt; run
the planner and regenerate the summary after changes so the two are comparable.
The compact summary groups beam-pruned states by safety tier, search width,
lead, active matchup, option and pruning cause, with a representative ranking,
estimated party, primary and backup answers, and item assignment. It distinguishes equivalent, previously seen and dominated states
from beam-capacity pruning. For capacity pruning the comparison is the best
retained state, not necessarily the state that displaced the candidate: lead
and matchup diversity also affect retention. Capacity details show the rank
and lead/matchup of each retained state. Costs are lexicographic; at widths
above one, the remaining-turn estimate is added to turns. Grouped examples do
not describe every item trial or every occurrence. The optional full trace
contains the individual recorded pruning details.
Width-one lead selection is summarized separately: its cost tuple represents
incomplete matchup, faint risk plus any boss-reservation penalty, answer-set
loss, consumed resources, an unused HP-ranking slot, turns and remaining opponent
HP, in that order. The selected lead and whether it was locked are recorded.

## Why was my line not found?

Save a plan diagnostic that includes your hand-built line, then run:

```powershell
npm run why -- my-line.json
npm run why -- my-line.json safety=crit-safe
npm run why -- my-line.json follow
npm run why -- my-line.json steps
```

Write options without leading dashes: PowerShell's `npm run` swallows `--flags`.
`opponent=most-likely` or `opponent=<minimum percent>` overrides which opponent
moves are considered.

The report replays the line turn by turn under the planner's rules. It lists
each opponent response with its AI chance and any response the planner would
reject at the chosen safety tier. `any` skips the safety requirement.

It does **not** run the search, so a line that passes may still never be
generated, for example because of candidate, beam or node limits. It does not
analyse team or item selection. It continues from the recorded history, so its
results can differ slightly from a from-scratch search.

`follow` then runs the search and reports, for each of your moves and switches,
whether it was kept, reached but not kept, or never reached, with the reason
where one was recorded. Opponent moves and HP are not compared. The first
dropped decision is usually the one to fix, since later ones are often never
reached.

This is a single search pass at one safety tier with held items as saved. The
app also tries other widths, item loadouts and the `any` fallback, so it can
find plans this pass does not. `width=<1-10>` and `nodes=<count>` change the
pass; run time grows quickly with the node count.

`steps` restarts a bounded search from the recorded history before each decision.
This can examine later decisions even if an earlier one was not retained.
It reports whether a matching continuation was observed, not whether the full
line would be found. Recorded opponent choices and HP may differ from the
planner's branches; an unspecified move cannot be assessed. A missing decision
can reflect a search limit, not a proven rejection. Each checkpoint has its own
node budget, so this may take several minutes.

To compare missed lines across planner changes, copy diagnostics into
`missed-lines\` and run `npm run cases -- update` once to save a baseline.
Run `npm run cases` after changes; it flags cases that gained or lost a complete
plan at the saved safety tier. It also reports whether the returned plan matches
the recorded decisions. The runner tries the planner's widths and item trials
but skips fallback safety tiers; it can be slow. See `missed-lines\README.md`.

## Testing a new idea

1. Write down the hypothesis and success criterion before changing the planner:
   what should improve, on which battles, and what must not regress? For example,
   compare completion at the requested safety tier, party faints, estimated
   faint risk, resources consumed, remaining HP, turns and search time.
2. Save representative inputs and settings, including both rosters, current
   state, inventory, AI profile, safety, width and any entered actions. Record
   the source revision **and any uncommitted changes** for each version.
   Include easy cases, known failures, close calls, ties, switch-ins, limited
   item stock and continued battles as relevant to the idea.
3. Run the same cases on the baseline and the candidate with identical inputs.
   Save the summaries, notes, outcomes, action sequences and relevant traces;
   include the full trace when investigating why a choice changed. Record
   runtime and budget warnings separately from plan quality. Check all
   conditional branches, not just the displayed representative line.
4. Compare per-case results as well as totals. Investigate changed actions or
   tiers, failures, regressions and budget exhaustion. Validate promising
   lines against the battle simulation and, when possible, the target game:
   a lower estimated risk is not by itself evidence of a safer real battle.
5. Turn meaningful discovered regressions into focused tests using production
   planner behavior. Relevant suites include `src/adapters/autoPlan.test.ts`,
   `src/adapters/autoPlan/autoPlanMatchups.test.ts` and
   `src/components/battle-planner/BattlePlanner.test.tsx`. Run the affected
   tests and `npm test -- src` for source changes. The full `npm test` also
   includes server integration tests that require SQL Server; skipped tests
   do not validate those integrations.

For a repeatable reduced Camper Gavi benchmark, run
`npx tsx --tsconfig tsconfig.app.json scripts\benchmark-auto-plan.ts 3`.
It reports each run's elapsed time, time to the first complete candidate,
search outcome, item changes and process memory. This is a reduced fixture, not
the Battle Girl Laura case; record the revision and worktree state separately.
To benchmark a saved plan summary instead, pass its path after the number of
runs, for example `npx tsx --tsconfig tsconfig.app.json scripts\benchmark-auto-plan.ts 1 sum1.txt`.
Add `first` after the path to benchmark only a width-1, 750-node search without
item optimization; this is not a full planner run.
Use `npx tsx --tsconfig tsconfig.app.json scripts\benchmark-auto-plan.ts 5 item-order`
for a small synthetic case where the useful Silk Scarf recipient comes after
eight weaker candidates. The last candidate time is when the last improved
complete plan was reported, not necessarily when an optimal plan was found.

On 2026-12-07, Node 22.14.0 on a Ryzen 7 9700X ran this reduced case three
times. At revision `7449a36` (with an unrelated `docs/note.md` edit), the runs
took 43.003, 42.296 and 43.240 seconds. With the uncommitted incremental
simulation and provisional-plan changes, they took 33.777, 33.637 and 34.116
seconds; the first complete candidate appeared after 4.398, 4.456 and 4.731
seconds. Every run reported the same six-turn win and Silk Scarf assignment.
These Node timings include a cold first run and warm subsequent runs; browser
worker messaging was not benchmarked.

The supplied Battle Girl Laura diagnostic provides a larger workload. On the
same machine, its first width-1, 750-node search (without item optimization)
had these three-run medians in the uncommitted worktree:

| Change | Median | Improvement from preceding stage |
| --- | ---: | ---: |
| Before AI optimizations | 32.220 s | — |
| Reuse opponent responses within a tactical state | 29.212 s | 9.3% |
| Cache move categories by generation | 25.768 s | 11.8% |
| Reuse cached AI damage calculations in the planner | 18.993 s | 26.3% |

This last stage was 41.1% faster than the first measurement. Its three runs
produced the same 823-entry trace and semantic hash as the preceding stage.
Sampled process RSS was roughly 350 MiB versus 323 MiB before that stage; this
is not peak memory. These timings do not measure the full search, browser
worker overhead or item optimization.

### Laura CPU profile

One CPU profile of the same limited first search took 19.099 seconds elapsed.
The largest sampled self-times were:

| Hotspot | Sampled CPU self-time | Work |
| --- | ---: | --- |
| Battle simulation runner | ~5.1 s | Replay actions and resolve battle steps |
| `snapshotBattlePlanStep` | ~3.5 s | Record HP, status, items and other state |
| Run & Bun AI graph | ~2.3 s | Predict opponent move choices |
| `partId` in the damage cache | ~1.4 s | Create keys for reusable calculations |

These are sampled self-times from one bounded search, not a breakdown of the
full Laura run. They do not measure item optimization, browser worker
messaging, or the inclusive time spent by whole functions and their callees.

The supplied completed Laura log requested `no-death` but reported a
`guaranteed-ko` at the less strict `any` tier, after reaching the item-search
budget. It is not a no-death plan and does not establish that no safe plan
exists. One full replay with the above changes took 434.674 seconds, with its
first complete provisional candidate at 306.061 seconds. It reported the same
outcome, safety tier, nine turns and trace count as the supplied log. Its
sampled RSS at completion was approximately 403 MiB. There is no comparable
full-run baseline timing, so this does not establish an end-to-end speedup.

On 2026-12-08, a scoped cache for unchanged pre-battle matchup estimates was
tried and removed: it did not demonstrate a meaningful end-to-end gain. In
isolated three-run comparisons on the reduced full search, median runtime was
18.570 seconds without the cache and 18.469 seconds with it, with identical
semantic hashes. One full Laura run with the cache took 459.183 seconds and
matched the earlier replay's semantic hash; the runs were on different days,
so their timings are not a controlled comparison.

To isolate the potential saving, 27 synthetic Laura item assignments were
passed through matchup preparation alone. Median preparation time fell from
222 ms to 25 ms with the cache; output hashes matched. These are not the
planner's exact item trials, but show why even a large percentage improvement
in this part has little effect on a multi-minute search. Continuation searches
were excluded from the experiment.

On the same Laura first-search benchmark, a further tactical-response cache,
an incremental whole-battle simulator and a snapshot-allocation change were
also tested separately and removed. The three-run median before these trials
was 19.492 seconds; their medians were 19.470, 19.259 and 19.603 seconds
respectively, with identical semantic hashes. None showed a reliable
meaningful improvement in this limited workload. A CPU profile identified
repeated battle replay and snapshot generation as substantial costs, but
reusing arbitrary branching states would require preserving all mutable battle
state and its history, including item, trap and safety information.

For the synthetic `item-order` case, five runs with the original type-booster
trial order found the improved one-turn plan after a median 85 ms; with the new
order, the median was 27 ms. Both returned the same outcome, safety tier, turn
count and item assignment. This is a deliberately small example, not a Laura
timing or evidence of a general speedup. In three reduced Camper Gavi full
searches, median completion was 16.194 seconds before and 16.013 seconds after;
that difference is too small to establish a reliable completion-time gain.
The reduced case returned the same outcome, tier, turns and item assignment;
its full trace hash changed because trial ordering changed.

On 2026-12-11, a Vite/Chromium worker smoke test on a four-logical-processor
browser ran a tiny width-1 case with two attackers, one opponent and four item
trials. Two serial runs took 30.4 and 58.9 ms; two one-worker runs took 304.4
and 321.3 ms; two two-worker runs took 368.7 and 391.2 ms. All six returned
equivalent plans. The runs were grouped by mode, not randomized, and are not a
controlled benchmark; they show that worker startup dominates small searches.
For a reduced Camper Gavi case sliced to three attackers and two opponents,
one serial run took 1187.5 ms (first candidate 444.9 ms) and one two-worker run
took 1621.4 ms (first candidate 368.7 ms); both returned the same ten-trial,
guaranteed-ko plan with Soft Sand on `player-0`. This is a single, uncontrolled
comparison and the parallel run regressed completion time. The coordinator
therefore runs the first trial serially, uses its measured duration to estimate
the remaining work, and avoids a fresh pool when estimated savings are below
1.5 seconds. The reduced Camper case subsequently estimated 308 ms of savings
and selected serial execution. These smoke tests do not measure peak aggregate
memory or establish performance on the full Laura workload.

One full Laura replay with the new ordering took 470.783 seconds. Its first
complete candidate appeared after 348.093 seconds and its last improved
candidate after 410.320 seconds. It returned a nine-turn `any`-tier win with
no item changes, reached the item-search budget and did not find a no-death
plan. The earlier baseline was a single run on a different day; these numbers
do not establish a full-search speedup or identical action sequences.

## Code map

- `src/adapters/autoPlan.ts`: single-matchup entry point and safety fallback.
- `src/adapters/autoPlan/autoPlanWholeBattle.ts`: whole-battle entry point,
  safety fallback, progressive widths and progress reporting.
- `src/adapters/autoPlan/autoPlanBattleSearch.ts`: battle-state expansion,
  switching, replacements and conditional continuations.
- `src/components/battle-planner/autoPlanWorker.ts` and
  `autoPlanTrialPool.ts`: browser-worker coordinator, bounded trial pool and
  ordered result reduction.
- `src/components/battle-planner/autoPlanTrialWorker.ts`: isolated item-trial
  worker.
- `src/adapters/autoPlan/autoPlanTactical.ts`: turn-by-turn matchup search.
- `src/adapters/autoPlan/autoPlanMatchups.ts` and `autoPlanBeam.ts`: matchup
  estimates, answer sets, state scoring and beam retention.
- `src/adapters/autoPlan/autoPlanMoves.ts`, `autoPlanLoadout.ts` and
  `autoPlanHp.ts`: move selection, item search and faint-risk estimation.
- `src/components/battle-planner/BattlePlanner.tsx`: UI settings, worker
  lifecycle, plan application and shareable diagnostics.
