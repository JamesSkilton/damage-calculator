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
lower-level API defaults to `any` risk and width 3 if those options are omitted.
Accurate species, stats, HP, abilities, moves, items and field conditions matter:
the planner cannot account for information it was not given. An empty opponent
held-item slot means no item, not an unknown item.

## Search in brief

1. **Estimate matchups.** For every player/opponent pair, the planner estimates
   the best damaging move, turns to KO, move order and safety against selected
   opponent responses. These quick estimates form each opponent's "answer set"
   of Pokémon that appear able to defeat it safely. The opponent with the
   fewest answers is treated as the boss; ties prefer the later roster entry.
   These estimates are heuristics, not complete battle simulations.
2. **Choose and expand battle states.** The whole-battle search considers leads,
   staying in, switching and matchup continuations, carrying simulated HP,
   status, items, boosts and field state forward. A voluntary switch takes a
   turn and can receive an opponent move. After a KO, Run & Bun mode predicts
   the next opponent; otherwise the first remaining roster entry is used.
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
   point, lost future answers, consumed items, weighted HP loss and turns.
   HP loss is weighted by a Pokémon's usefulness against remaining opponents.
   Wider searches also use an optimistic remaining-turn heuristic and retain
   some diversity between leads and active matchups. Completed wins are
   retained ahead of incomplete states.
5. **Try held-item assignments.** At the requested width, the planner can
   replan with alternative pre-battle item assignments, respecting shared bag
   and held-item stock when inventory is supplied. Without a bag it uses a
   generic shortlist and treats stock as unlimited. Item optimization is
   bounded and may use the next trainer's roster as lookahead. Bag items are
   not used as mid-battle healing.

The tactical ranking is separate from the whole-battle cost: it favors a KO,
then lower estimated faint probability, fewer consumed resources, more
remaining HP, fewer turns and less opponent HP, in that order. Decision-trace
`cost` values are diagnostic scores for individual decisions; they are not
necessarily the complete ranking tuple.

### Search limits

The UI offers widths 1, 3 and 10. For width 3 the planner tries widths 1 and 3;
for width 10 it tries 1, 3 and 10, retaining the best result for the safety
tier. Each width gets a per-search node budget of `floor(1500 / number of
widths)` at minimum, increasing in proportion to width up to 1500 nodes for
the requested width. Conditional continuations share that search's budget,
with per-branch limits that reserve capacity for other lines.
Item trials are separate searches using the minimum per-width node budget.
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
changed during the search. To send a reproducible case, open **Share plan
summary**, optionally select **Include full search trace and conditional
responses**, then select **Generate summary** and **Copy summary**. The summary
includes the current battle and plan alongside the last auto-plan attempt; run
the planner and regenerate the summary after changes so the two are comparable.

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

## Code map

- `src/adapters/autoPlan.ts`: single-matchup entry point and safety fallback.
- `src/adapters/autoPlan/autoPlanWholeBattle.ts`: whole-battle entry point,
  safety fallback, progressive widths and progress reporting.
- `src/adapters/autoPlan/autoPlanBattleSearch.ts`: battle-state expansion,
  switching, replacements and conditional continuations.
- `src/adapters/autoPlan/autoPlanTactical.ts`: turn-by-turn matchup search.
- `src/adapters/autoPlan/autoPlanMatchups.ts` and `autoPlanBeam.ts`: matchup
  estimates, answer sets, state scoring and beam retention.
- `src/adapters/autoPlan/autoPlanMoves.ts`, `autoPlanLoadout.ts` and
  `autoPlanHp.ts`: move selection, item search and faint-risk estimation.
- `src/components/battle-planner/BattlePlanner.tsx`: UI settings, worker
  lifecycle, plan application and shareable diagnostics.
