# Missed lines

Each `.json` file here is a plan diagnostic containing a line entered by hand.
Replay it first to check whether it wins and meets the chosen safety tier.

1. Copy the diagnostic into this folder with a descriptive name.
2. Run `npm run cases -- update` to record whether the planner finds it now.
3. After a planner change, run `npm run cases`. It reports newly found and lost
   cases, and fails if any case was lost. Add `update` to accept the results.

A case counts as found when the planner returns any complete plan at the saved
safety tier. The report also says whether that plan matches the saved moves and
switches, treating an unspecified move as a wildcard. Pass part of a file name
to run only matching cases, for example `npm run cases -- takao`.

The runner tries the planner's normal widths and item loadouts, but skips
fallback safety tiers because they cannot satisfy the saved tier. Runs can
take many minutes; progress is printed as the search proceeds. Keep diagnostic
inputs and baseline unchanged when comparing revisions, and update the
baseline only when deliberately accepting a new result.
