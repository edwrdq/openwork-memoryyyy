#!/usr/bin/env bash
# End-to-end test for packaging/azure-vps/memory-sync.sh and its merge driver.
#
# Two clones of a bare remote stand in for two machines. A throwaway HTTP
# server stands in for the model endpoint, so no test ever calls a real
# provider. Each case runs in its own temp directory under /tmp and cleans up
# its own processes.
#
#   bash packaging/azure-vps/test/memory-sync.test.sh
#
# Exits non-zero on the first failing case.
set -uo pipefail

# The suite cleans up its temp root, so a failing case can leave nothing behind
# to look at. Three ways to keep a run around:
#   bash memory-sync.test.sh --keep                 everything
#   KEEP_FAILED=1 bash memory-sync.test.sh          only the first failing case
#   TEST_ROOT=/some/dir bash memory-sync.test.sh    run in a directory of your own
SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node)"
ROOT="${TEST_ROOT:-$(mktemp -d "/tmp/openwork-memory-sync-test.XXXXXX")}"
KEEP="${KEEP_FAILED:-}"
for arg in "$@"; do
  case "$arg" in
  --keep) KEEP=all ;;
  *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

PASS=0
FAIL=0

cleanup_root() {
  if [ "$KEEP" = "all" ]; then
    say ""
    say "kept: $ROOT"
    return 0
  fi
  if [ "$KEEP" = "failed" ] && [ -n "$CURRENT_DIR" ]; then
    say ""
    say "kept the failing case: $CURRENT_DIR"
    local other
    for other in "$ROOT"/*; do
      [ "$other" = "$CURRENT_DIR" ] || rm -rf "$other"
    done
    return 0
  fi
  rm -rf "$ROOT"
}
trap cleanup_root EXIT

say() { printf '%s\n' "$*"; }

start_case() {
  say ""
  say "== $1"
  CASE_DIR="$ROOT/$1"
  CURRENT_DIR="$CASE_DIR"
  mkdir -p "$CASE_DIR"
}

pass() {
  PASS=$((PASS + 1))
  say "ok   - $1"
}

fail() {
  FAIL=$((FAIL + 1))
  say "FAIL - $1"
  [ "$KEEP" = "all" ] || KEEP=failed
}

check() {
  local label="$1"
  shift
  if "$@"; then
    pass "$label"
  else
    fail "$label"
  fi
}

# --- fixtures --------------------------------------------------------------

# A bare remote and two clones, each with its own copy of the scripts so the
# drivers are registered per clone exactly like a real machine. The packaging
# directory is flattened to the top of the copy, so `memory-sync.sh` finds its
# driver and installer scripts the same way a real install does.
make_two_machines() {
  CASE_DIR="${CASE_DIR:-$ROOT/case}"
  mkdir -p "$CASE_DIR"
  git init -q --bare "$CASE_DIR/remote.git"
  git -C "$CASE_DIR/remote.git" symbolic-ref HEAD refs/heads/main

  for side in homelab pc; do
    mkdir -p "$CASE_DIR/$side"
    git clone -q "$CASE_DIR/remote.git" "$CASE_DIR/$side/work"
    mkdir -p "$CASE_DIR/$side/scripts"
    if [ -f "$SOURCE_DIR/memory-sync.sh" ]; then
      # Running inside packaging/azure-vps already.
      cp -r "$SOURCE_DIR/." "$CASE_DIR/$side/scripts"
    else
      cp -r "$SOURCE_DIR/packaging/azure-vps/." "$CASE_DIR/$side/scripts"
    fi
  done
}

setup_machine() {
  local side="$1"
  local dir="$CASE_DIR/$side/work"
  git -C "$dir" config user.name "test-$side"
  git -C "$dir" config user.email "test-$side@example.com"
  git -C "$dir" config commit.gpgsign false
  git -C "$dir" config core.autocrlf false
  # What setup registers on a real machine: the drivers belong to this repo.
  # The model key lives in an env file, not in git config, so the merge of a
  # model answer works on the same terms as a real install.
  cat >"$CASE_DIR/$side.env" <<EOF
OPENWORK_MEMORY_SYNC_MACHINE=$side
OPENWORK_MEMORY_SYNC_ENV_FILE=$CASE_DIR/$side.env
EOF
  chmod 600 "$CASE_DIR/$side.env"
  local driver_js quoted
  driver_js="$CASE_DIR/$side/scripts/driver/memory-merge.mjs"
  quoted="$(printf "'%s'" "$(printf '%s' "$driver_js" | sed "s/'/'\\''/g")")"
  git -C "$dir" config "memorysync.envFile" "$CASE_DIR/$side.env"
  git -C "$dir" config "merge.memory-index.name" "openwork memory index"
  git -C "$dir" config "merge.memory-index.driver" "node $quoted index %O %A %B"
  git -C "$dir" config "merge.memory-topic.name" "openwork memory topic"
  git -C "$dir" config "merge.memory-topic.driver" "node $quoted topic %O %A %B"
  git -C "$dir" symbolic-ref HEAD >/dev/null 2>&1 || git -C "$dir" checkout -q -b main
  # The second machine starts from whatever the first one already pushed.
  if git -C "$dir" fetch -q origin main 2>/dev/null; then
    git -C "$dir" reset -q --hard origin/main
  fi
  cat >"$dir/.gitattributes" <<'EOF'
MEMORY.md merge=memory-index
topics/*.md merge=memory-topic
*.tmp -text
EOF
  cat >"$dir/.gitignore" <<'EOF'
settings.json
*.tmp
*.md.keep
EOF
  printf '# Memory\n' >"$dir/MEMORY.md"
  mkdir -p "$dir/topics" "$dir/transcripts"
  touch "$dir/transcripts/.keep"
  git -C "$dir" add -A
  if ! git -C "$dir" rev-parse --verify HEAD >/dev/null 2>&1; then
    git -C "$dir" commit -q -m "initial"
  elif ! git -C "$dir" diff --cached --quiet; then
    git -C "$dir" commit -q -m "initial"
  fi
  if ! git -C "$dir" show-ref --verify --quiet refs/remotes/origin/main; then
    git -C "$dir" push -q -u origin main
  fi
}

# Runs `memory-sync.sh run` inside a real clone, so git's own conflict
# machinery is exercised rather than a hand-rolled call.
run_sync() {
  local side="$1"
  local out
  out="$CASE_DIR/$side-$(date +%s%N).log"
  local dir="$CASE_DIR/$side/work"
  set +e
  OPENWORK_MEMORY_SYNC_MACHINE="$side" \
    OPENWORK_MEMORY_DIR="$dir" \
    OPENWORK_MEMORY_SYNC_STATE_DIR="$CASE_DIR/$side-state" \
    bash "$CASE_DIR/$side/scripts/memory-sync.sh" run "$dir" >"$out" 2>&1
  local code=$?
  set -e
  say "  ($side) exit $code"
  sed 's/^/  /' "$out"
  return $code
}

# Two machines edit the same topic on top of a common base, so the merge has a
# real base version. The commit that pushes each edit is made by the test, and
# origin/main is fetched inside the clone.
make_topic_conflict() {
  local slug="$1" base_body="$2" ours_body="$3" theirs_body="$4"
  local ours_branch=1

  for side in homelab pc; do
    local dir="$CASE_DIR/$side/work"
    if [ "$side" = pc ]; then
      git -C "$dir" fetch -q origin
      git -C "$dir" reset -q --hard origin/main
    fi
    {
      echo "---"
      echo "type: project"
      echo "title: $slug"
      echo "summary: a note"
      echo "createdAt: 2026-01-01T00:00:00Z"
      echo "updatedAt: 2026-01-0${ours_branch}T00:00:00Z"
      echo "---"
      echo
      if [ "$side" = homelab ]; then printf '%s\n' "$ours_body"; else printf '%s\n' "$theirs_body"; fi
    } >"$dir/topics/$slug.md"
    if [ "$ours_branch" -eq 1 ]; then
      printf -- '- [%s](topics/%s.md): a note\n' "$slug" "$slug" >>"$dir/MEMORY.md"
      git -C "$dir" add -A
      git -C "$dir" commit -q -m "base $slug"
      git -C "$dir" push -q origin main
    else
      git -C "$dir" add -A
      git -C "$dir" commit -q -m "edit $slug"
    fi
    ours_branch=$((ours_branch + 1))
  done

  # homelab edits on top of the base and pushes; pc keeps its own edit.
  local dir="$CASE_DIR/homelab/work"
  {
    echo "---"
    echo "type: project"
    echo "title: $slug"
    echo "summary: a note"
    echo "createdAt: 2026-01-01T00:00:00Z"
    echo "updatedAt: 2026-01-02T00:00:00Z"
    echo "---"
    echo
    printf '%s\n' "$base_body"
  } >"$dir/topics/$slug.md"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m "edit $slug on homelab"
  git -C "$dir" push -q origin main
  git -C "$CASE_DIR/pc/work" fetch -q origin
}

topic_contains() {
  local side="$1" slug="$2" needle="$3"
  grep -qF -- "$needle" "$CASE_DIR/$side/work/topics/$slug.md"
}

index_has_slug() {
  local side="$1" slug="$2"
  grep -q -- "- \[$slug\](topics/" "$CASE_DIR/$side/work/MEMORY.md"
}

index_line_count() {
  local side="$1" slug="$2"
  grep -c -- "^- \[$slug\](" "$CASE_DIR/$side/work/MEMORY.md" || true
}

# --- mock model endpoint ---------------------------------------------------

# Serves one canned chat-completions response per line of $MOCK_RESPONSES, and
# writes each request body to $MOCK_REQUESTS so a test can assert it was or was
# not called. A merge driver runs inside the git process, so the address is
# written into the ready-made env file rather than exported. `files` is here
# for the cases that build the two clones themselves.
start_mock_model() {
  MOCK_REQUESTS="$CASE_DIR/requests.log"
  MOCK_PORT_FILE="$CASE_DIR/port"
  : >"$MOCK_REQUESTS"
  PORT_FILE="$MOCK_PORT_FILE" REQUESTS_FILE="$MOCK_REQUESTS" RESPONSES_FILE="$CASE_DIR/responses.json" \
    "$NODE_BIN" "$SOURCE_DIR/test/mock-model-server.mjs" &
  MOCK_PID=$!
  for _ in $(seq 1 50); do
    [ -s "$MOCK_PORT_FILE" ] && break
    sleep 0.1
  done
  [ -s "$MOCK_PORT_FILE" ] || return 1
  MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
  export OPENWORK_MEMORY_SYNC_BASE_URL="http://127.0.0.1:$MOCK_PORT"
  export OPENWORK_MEMORY_SYNC_MODEL="mock-merge-model"
  export OPENWORK_MEMORY_SYNC_API_KEY="test-key"
  export OPENWORK_MEMORY_SYNC_TIMEOUT_MS="5000"
  # A merge driver runs in a shell of its own, so the key has to come from the
  # env file the way it does on a real machine.
  local file
  for file in "$CASE_DIR/homelab.env" "$CASE_DIR/pc.env"; do
    cat >>"$file" <<EOF
OPENWORK_MEMORY_SYNC_BASE_URL=http://127.0.0.1:$MOCK_PORT
OPENWORK_MEMORY_SYNC_MODEL=mock-merge-model
OPENWORK_MEMORY_SYNC_API_KEY=test-key
OPENWORK_MEMORY_SYNC_TIMEOUT_MS=5000
EOF
  done
}

stop_mock_model() {
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  wait "$MOCK_PID" 2>/dev/null
  unset OPENWORK_MEMORY_SYNC_BASE_URL OPENWORK_MEMORY_SYNC_MODEL OPENWORK_MEMORY_SYNC_API_KEY
  MOCK_PID=""
}

mock_request_count() {
  wc -l <"$MOCK_REQUESTS" 2>/dev/null | tr -d ' '
}

# --- cases -----------------------------------------------------------------

start_case "both sides gain a topic and the index keeps both lines"
make_two_machines
setup_machine homelab
setup_machine pc
{
  printf -- '- [homelab-only](topics/homelab-only.md): written on the server\n'
} >>"$CASE_DIR/homelab/work/MEMORY.md"
cat >"$CASE_DIR/homelab/work/topics/homelab-only.md" <<'EOF'
---
type: project
title: Homelab only
summary: written on the server
createdAt: 2026-01-01T00:00:00Z
updatedAt: 2026-01-01T00:00:00Z
---

Lives on the server.
EOF
run_sync homelab || fail "homelab sync exited non-zero"

{
  printf -- '- [pc-only](topics/pc-only.md): written on the desktop\n'
} >>"$CASE_DIR/pc/work/MEMORY.md"
cat >"$CASE_DIR/pc/work/topics/pc-only.md" <<'EOF'
---
type: project
title: PC only
summary: written on the desktop
createdAt: 2026-01-01T00:00:00Z
updatedAt: 2026-01-01T00:00:00Z
---

Lives on the desktop.
EOF
run_sync pc || fail "pc sync exited non-zero"
run_sync homelab || fail "second homelab sync exited non-zero"

check "homelab has its own topic" test -f "$CASE_DIR/homelab/work/topics/homelab-only.md"
check "homelab pulled the pc topic" test -f "$CASE_DIR/homelab/work/topics/pc-only.md"
check "pc has its own topic" test -f "$CASE_DIR/pc/work/topics/pc-only.md"
check "pc pulled the homelab topic" test -f "$CASE_DIR/pc/work/topics/homelab-only.md"
check "homelab index has both lines" index_has_slug homelab homelab-only
check "homelab index has the pc line" index_has_slug homelab pc-only
check "pc index has both lines" index_has_slug pc homelab-only
check "no duplicate pointer for pc-only on homelab" test "$(index_line_count homelab pc-only)" = "1"

start_case "same topic edited on both sides merges through the model"
make_two_machines
setup_machine homelab
setup_machine pc
start_mock_model || fail "mock server did not start"
printf '%s\n' '{"ok":true}' >"$CASE_DIR/responses.json"
cat >"$CASE_DIR/responses.json" <<'EOF'
["---\ntype: project\ntitle: shared-note\nsummary: a note\ncreatedAt: 2026-01-01T00:00:00Z\nupdatedAt: 2026-01-05T00:00:00Z\n---\n\nFrom homelab: the server lives in the rack.\nFrom pc: it answers on port 8787.\n"]
EOF
make_topic_conflict shared-note \
  "base version of the note" \
  "the server lives in the rack" \
  "it answers on port 8787"
run_sync pc || fail "pc sync exited non-zero"
stop_mock_model

check "mock endpoint was called once" test "$(mock_request_count)" = "1"
check "merged topic keeps the pc fact" topic_contains pc shared-note "port 8787"
check "merged topic keeps the homelab fact" topic_contains pc shared-note "lives in the rack"
check "merged topic has newer updatedAt" grep -q "updatedAt: 2026-01-05T00:00:00Z" "$CASE_DIR/pc/work/topics/shared-note.md"
check "no conflict file was written" bash -c "! ls \"$CASE_DIR\"/pc/work/topics/*.conflict-* >/dev/null 2>&1"

start_case "invalid model output falls back and loses nothing"
make_two_machines
setup_machine homelab
setup_machine pc
start_mock_model || fail "mock server did not start"
cat >"$CASE_DIR/responses.json" <<'EOF'
["title: no frontmatter here\n\n", "---\ntype: project\ntitle: shared-note\n---\n\n"]
EOF
make_topic_conflict shared-note \
  "base version of the note" \
  "the server lives in the rack" \
  "it answers on port 8787"
run_sync pc || fail "pc sync exited non-zero"
local_conflicts="$(find "$CASE_DIR/pc/work/topics" -maxdepth 1 -name '*.conflict-*' | wc -l | tr -d ' ')"
conflict_file="$(find "$CASE_DIR/pc/work/topics" -maxdepth 1 -name '*.conflict-*' | head -1)"
stop_mock_model

check "one model response was consumed" test "$(mock_request_count)" = "1"
check "a conflict file was written" test "$local_conflicts" = "1"
check "our version stayed as the topic" topic_contains pc shared-note "port 8787"
check "our version is the note itself, not git's conflict markers" \
  bash -c "! grep -q '^<<<<<<< ' \"$CASE_DIR/pc/work/topics/shared-note.md\""
show_conflict() {
  echo "    conflict file: ${1:-unset}"
  [ -n "${1:-}" ] && sed 's/^/    /' "$1"
  echo "    topic: $CASE_DIR/pc/work/topics/shared-note.md"
  [ -f "$CASE_DIR/pc/work/topics/shared-note.md" ] && sed 's/^/    /' "$CASE_DIR/pc/work/topics/shared-note.md"
  echo "    MEMORY.md:"
  sed 's/^/    /' "$CASE_DIR/pc/work/MEMORY.md"
  return 1
}

check "the other version survived in the conflict file" \
  grep -qF "base version of the note" "$conflict_file" ||
  show_conflict "$conflict_file"
check "the other version kept its frontmatter" grep -q "^type: project" "$conflict_file"
check "the conflict file has an index line" grep -q -- "conflict-" "$CASE_DIR/pc/work/MEMORY.md"
check "the conflict copy was committed, so the next push carries it" \
  bash -c "git -C \"$CASE_DIR/pc/work\" ls-tree -r --name-only HEAD | grep -q 'conflict-'"
check "the next run has nothing left to do" run_sync pc
check "and it did not commit the same conflict copy again" \
  bash -c "[ \"\$(git -C \"$CASE_DIR/pc/work\" ls-tree -r --name-only HEAD | grep -c 'conflict-')\" = \"1\" ]"

start_case "a missing env file is reported and the fallback still runs"
make_two_machines
setup_machine homelab
setup_machine pc
make_topic_conflict shared-note \
  "base version of the note" \
  "the server lives in the rack" \
  "it answers on port 8787"
rm -f "$CASE_DIR/pc.env"
sync_out="$(run_sync pc 2>&1)" || fail "pc sync exited non-zero"
check "the missing env file is named in the log" \
  grep -qF "memory-sync: env file not found: $CASE_DIR/pc.env" <<<"$sync_out"
check "the fallback kept both versions" \
  bash -c "ls \"$CASE_DIR\"/pc/work/topics/*.conflict-* >/dev/null 2>&1"

start_case "a sensitive topic is never sent to the model"
make_two_machines
setup_machine homelab
setup_machine pc
start_mock_model || fail "mock server did not start"
printf '%s\n' '{"ok":true}' >"$CASE_DIR/responses.json"
make_topic_conflict private-note \
  "base version of the note" \
  "the server lives in the rack" \
  "it answers on port 8787"

for side in homelab pc; do
  file="$CASE_DIR/$side/work/topics/private-note.md"
  sed -i 's/^summary:/sensitive: true\nsummary:/' "$file"
done
git -C "$CASE_DIR/pc/work" add -A
git -C "$CASE_DIR/pc/work" commit -q -m "mark sensitive"
git -C "$CASE_DIR/homelab/work" add -A
git -C "$CASE_DIR/homelab/work" commit -q -m "mark sensitive"
run_sync pc || fail "pc sync exited non-zero"
requests="$(mock_request_count)"
stop_mock_model

check "the mock endpoint received no request" test "$requests" = "0"
check "a conflict file was written" bash -c "ls \"$CASE_DIR\"/pc/work/topics/*.conflict-* >/dev/null 2>&1"
check "our sensitive version stayed" topic_contains pc private-note "port 8787"

start_case "an unreachable remote exits 0 and pushes on the next run"
make_two_machines
setup_machine homelab
setup_machine pc
git -C "$CASE_DIR/homelab/work" remote set-url origin "$CASE_DIR/remote.gone"
printf -- '- [offline-note](topics/offline-note.md): written offline\n' >>"$CASE_DIR/homelab/work/MEMORY.md"
cat >"$CASE_DIR/homelab/work/topics/offline-note.md" <<'EOF'
---
type: project
title: Offline note
summary: written offline
createdAt: 2026-01-01T00:00:00Z
updatedAt: 2026-01-01T00:00:00Z
---

Written while the network was down.
EOF

run_sync homelab
offline_code=$?
check "first run exited 0" test "$offline_code" = "0"
check "the local commit was kept" test "$(git -C "$CASE_DIR/homelab/work" rev-parse HEAD)" != "$(git -C "$CASE_DIR/remote.git" rev-parse main)"
check "nothing reached the bare remote" bash -c "! git -C \"$CASE_DIR/remote.git\" cat-file -e main:topics/offline-note.md 2>/dev/null"

git -C "$CASE_DIR/homelab/work" remote set-url origin "$CASE_DIR/remote.git"
run_sync homelab || fail "recovery sync exited non-zero"
check "the offline note reached the remote" bash -c "git -C \"$CASE_DIR/remote.git\" cat-file -e main:topics/offline-note.md"

start_case "a MEMORY.md conflict resolves to a union without duplicates"
make_two_machines
setup_machine homelab
setup_machine pc
{
  printf -- '- [base-note](topics/base-note.md): the shared note\n'
} >>"$CASE_DIR/homelab/work/MEMORY.md"
cat >"$CASE_DIR/homelab/work/topics/base-note.md" <<'EOF'
---
type: project
title: Base note
summary: the shared note
createdAt: 2026-01-01T00:00:00Z
updatedAt: 2026-01-01T00:00:00Z
---

Shared.
EOF
run_sync homelab || fail "seed sync exited non-zero"
run_sync pc || fail "pc seed sync exited non-zero"

# Both sides add a different pointer line, then change the summary text of the
# shared one, so the index itself conflicts.
for side in homelab pc; do
  dir="$CASE_DIR/$side/work"
  printf -- '- [%s-note](topics/%s-note.md): from %s\n' "$side" "$side" "$side" >>"$dir/MEMORY.md"
  cat >"$dir/topics/$side-note.md" <<EOF
---
type: project
title: $side note
summary: from $side
createdAt: 2026-01-01T00:00:00Z
updatedAt: 2026-01-01T00:00:00Z
---

From $side.
EOF

  sed -i 's/^summary: the shared note$/summary: the shared note, reworded on '"$side"'/' "$dir/topics/base-note.md"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m "index edit on $side"
done
git -C "$CASE_DIR/homelab/work" push -q origin main
git -C "$CASE_DIR/pc/work" fetch -q origin

run_sync pc || fail "index conflict sync exited non-zero"
run_sync homelab || fail "homelab index conflict sync exited non-zero"

check "homelab line survived" index_has_slug pc homelab-note
check "pc line survived" index_has_slug pc pc-note
check "base line survived" index_has_slug pc base-note
check "no duplicate base-note lines" test "$(index_line_count pc base-note)" = "1"
check "no git conflict markers left in the index" \
  bash -c "! grep -qE '^(<<<<<<<|=======|>>>>>>>)' \"$CASE_DIR/pc/work/MEMORY.md\""
check "homelab also has both new lines" index_has_slug homelab homelab-note
check "homelab has exactly one base-note line" test "$(index_line_count homelab base-note)" = "1"

say ""
say "passed: $PASS, failed: $FAIL"
[ "$FAIL" -eq 0 ]
