#!/usr/bin/env bash
# Approve or deny a fix that the agent holds for a person. Run on the agent host, as a user who
# can read the operator token (the agent's own user, or root).
#   deploy/approve.sh '<owner/repo#run.attempt>' approve|deny <patch id from the report> ["note for the model"]
set -euo pipefail
run="${1:?run id, as shown in the report}"
decision="${2:?approve or deny}"
patch="${3:?patch id: the start of the patch SHA-256, as shown in the report}"
note="${4:-}"
state="${RADOUB_STATE_DIR:?set RADOUB_STATE_DIR to the state directory of the agent}"
port="${PORT:-${RADOUB_PORT:-3100}}"
body=$(RUN="$run" DECISION="$decision" PATCH="$patch" NOTE="$note" node -e '
  const out = { run: process.env.RUN, decision: process.env.DECISION, patch: process.env.PATCH };
  if (process.env.NOTE) out.note = process.env.NOTE;
  process.stdout.write(JSON.stringify(out));')
# The token goes to curl through a config on stdin, so it never appears in argv.
printf 'header = "authorization: Bearer %s"\n' "$(cat "$state/operator-token")" |
  curl -fsS --config - -X POST "http://127.0.0.1:$port/ci/approve" -H 'content-type: application/json' --data "$body"
echo
