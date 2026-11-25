# radoub

## Merging
Agents on the VPS don't merge PRs (a managed policy blocks `gh pr merge` there). Open the PR, then hand it to keysrs-server with T3 `delegate_task` (environmentId f4e6829e-0597-4961-b2a7-acb4237212bc). The agent there checks the gates before a squash merge: CI green on the head SHA, code review done and its findings fixed, not a draft, rebased on main. Then it deletes the branch.
