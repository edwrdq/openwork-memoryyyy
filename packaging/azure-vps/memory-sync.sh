#!/usr/bin/env bash
# Sync an OpenWork memory folder between machines through a private git repo.
#
#   memory-sync.sh setup <git-remote-url> [path-to-memory-folder]
#   memory-sync.sh run   [path-to-memory-folder]
#
# setup adopts the memory already on the machine, writes .gitignore and
# .gitattributes, registers the merge drivers in this repo's git config, and
# tells you the timer to install. As root it sets up the server machine's
# folder for the openwork user; as yourself it sets up the desktop app's
# folder.
#
# run commits local changes, fetches, merges, pushes, then picks up anything
# the other machine pushed meanwhile. It exits 0 when the network or the remote
# is down and retries on the next tick. Nothing is ever force-pushed or
# rebased, so the other machine's commits always survive.
set -euo pipefail

SELF="${BASH_SOURCE[0]}"
SCRIPT_DIR="$(cd "$(dirname "$SELF")" && pwd)"
BRANCH="main"
TIMER_NAME="openwork-memory-sync"

# Read as root the first time; the memory-sync.sh setup command explains it.
load_env() {
  [ -n "${ENV_FILE:-}" ] && [ -f "$ENV_FILE" ] || return 0
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
    OPENWORK_MEMORY_SYNC_BASE_URL | OPENWORK_MEMORY_SYNC_MODEL | OPENWORK_MEMORY_SYNC_API_KEY | OPENWORK_MEMORY_SYNC_TIMEOUT_MS | OPENWORK_MEMORY_SYNC_TRANSCRIPTS)
      export "$key=$value"
      ;;
    esac
  done <"$ENV_FILE"
}

MODE="${1:-}"
case "$MODE" in
setup)
  ARG_REMOTE="${2:-}"
  ARG_DIR="${3:-}"
  [ -n "$ARG_REMOTE" ] || {
    echo "usage: memory-sync.sh setup <git-remote-url> [path-to-memory-folder]" >&2
    exit 2
  }
  ;;
run)
  ARG_REMOTE=""
  ARG_DIR="${2:-}"
  ;;
setup-repo)
  # Internal: the repo half of `setup`, run as the user who owns the memory
  # folder so every file and .git object stays theirs.
  ARG_REMOTE="${2:-}"
  ARG_DIR="${3:-}"
  ;;
*)
  echo "usage: memory-sync.sh setup <git-remote-url> [path-to-memory-folder]" >&2
  echo "       memory-sync.sh run [path-to-memory-folder]" >&2
  exit 2
  ;;
esac

die() {
  echo "memory-sync: $*" >&2
  exit 1
}
log() { echo "memory-sync: $*"; }

command -v git >/dev/null 2>&1 || die "git is not installed"

ADMIN=0
REL_PATH=""
SERVICE_HOME=""
SERVICE_USER="$(id -un)"
SERVICE_GROUP="$(id -gn)"
GIT_ID_NAME="$SERVICE_USER-openwork-memory-sync"
GIT_ID_EMAIL="$SERVICE_USER@$(hostname -s 2>/dev/null || echo machine)"

if [ "$MODE" = "setup" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    ADMIN=1
    SERVICE_USER="${OPENWORK_MEMORY_SYNC_USER:-openwork}"
    id "$SERVICE_USER" >/dev/null 2>&1 || die "no such user: $SERVICE_USER"
    SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
    SERVICE_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
    [ -n "$SERVICE_HOME" ] || die "cannot find the home directory of $SERVICE_USER"
    ENV_FILE="${OPENWORK_MEMORY_SYNC_ENV_FILE:-/etc/openwork/memory-sync.env}"
    LAUNCHER_DIR="/usr/local/bin"
    MEMORY_DIR="${ARG_DIR:-$SERVICE_HOME/.openwork/memory}"
    GIT_ID_NAME="$SERVICE_USER-openwork-memory-sync"
    GIT_ID_EMAIL="$SERVICE_USER@$(hostname -s 2>/dev/null || echo machine)"
  else
    SERVICE_HOME="$HOME"
    ENV_FILE="${OPENWORK_MEMORY_SYNC_ENV_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/openwork/memory-sync.env}"
    LAUNCHER_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/openwork"
    MEMORY_DIR="${ARG_DIR:-$HOME/.openwork/memory}"
  fi
else
  MEMORY_DIR="${ARG_DIR:-${OPENWORK_MEMORY_DIR:-$HOME/.openwork/memory}}"
  ENV_FILE="${OPENWORK_MEMORY_SYNC_ENV_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/openwork/memory-sync.env}"
  LAUNCHER_DIR=""
fi

case "$ENV_FILE" in /*) ;; *) ENV_FILE="$PWD/$ENV_FILE" ;; esac
SSH_KEY="${OPENWORK_MEMORY_SYNC_SSH_KEY:-${SERVICE_HOME:-$HOME}/.ssh/openwork-memory}"
LAUNCHER="$LAUNCHER_DIR/$TIMER_NAME.sh"
DRIVER_JS="$SCRIPT_DIR/driver/memory-merge.mjs"

# Environment is optional. With no key, a topic edited on both sides keeps both
# versions instead of asking a model to merge them. `run` loads it once; merge
# drivers are started by git, so each of them loads the same file itself.
# The merge driver lives in this script so a machine can be set up from this
# file alone. Setup writes it next to the installed launcher and registers that
# path with git.
write_driver() {
  local dest="$1"
  install -d -m 0755 "$(dirname "$dest")"
  cat >"$dest" <<'MEMORY_MERGE_JS_EOF'
#!/usr/bin/env node
// Merge driver for a synced OpenWork memory folder. Git runs it as
// `node '<memory-merge.mjs>' index|topic %O %A %B` from the memory repo.
//
// A successful merge is written back to the %A path and exits 0. A non-zero
// exit leaves the file to git, and the sync script then keeps both versions
// instead of picking a winner.
//
// index: a deterministic union of the pointer lines in MEMORY.md, de-duplicated
//        by slug. When the same slug has two different summaries, the one whose
//        topic file has the newer updatedAt wins.
// topic: one merged topics/<slug>.md. Either side sensitive, or no usable
//        model, means the fallback: keep ours, and the caller stores theirs as
//        topics/<slug>.conflict-<machine>-<timestamp>.md.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ENV_KEYS = new Set([
  "OPENWORK_MEMORY_SYNC_BASE_URL",
  "OPENWORK_MEMORY_SYNC_MODEL",
  "OPENWORK_MEMORY_SYNC_API_KEY",
  "OPENWORK_MEMORY_SYNC_TIMEOUT_MS",
  "OPENWORK_MEMORY_SYNC_TRANSCRIPTS",
]);

// Git runs drivers with cwd at the worktree root, so the repo config names the
// env file. Reading it here keeps paths with spaces out of the shell command.
function loadEnvFile() {
  let envPath = "";
  try {
    envPath = execFileSync("git", ["config", "--get", "memorysync.envFile"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return;
  }
  if (!envPath) return;
  let text;
  try {
    text = readFileSync(envPath, "utf8");
  } catch {
    process.stderr.write(`memory-sync: env file not found: ${envPath}\n`);
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!ENV_KEYS.has(key)) continue;
    process.env[key] = line.slice(at + 1).trim();
  }
}

const INDEX_HEADER = "# Memory";
const POINTER_RE = /^- \[([^\]]+)\]\(([^)]*)\):[ \t]*(.*)$/;

function parseArgs(argv) {
  const out = { positionals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--slug" || arg === "--machine" || arg === "--memory-root") {
      out[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[i + 1] ?? "";
      i += 1;
    } else {
      out.positionals.push(arg);
    }
  }
  return out;
}

async function readIfExists(path) {
  if (!path || path === "/dev/null") return "";
  return readFile(path, "utf8").catch(() => "");
}

// Only the merge stage a driver was started for has a stable path, so read the
// others back through git. Used when a driver is handed placeholder values
// instead of the three real files.
async function readMergeStage(stage) {
  const relative = process.env.REL_PATH || process.env.GIT_MERGE_RELATIVE_PATH || "";
  if (!relative) throw new Error("no merge path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const { stdout } = await run("git", ["show", `:${stage}:${relative}`], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

function pathReadProblem(text) {
  return /^(%[OAB]|\.merge_file_[a-z]+)$/.test((text ?? "").trim());
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { fields: new Map(), body: text };
  const fields = new Map();
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const field = /^([A-Za-z_][A-Za-z0-9_]*):[ \t]*(.*)$/.exec(line);
    if (!field) continue;
    fields.set(field[1], (field[2] ?? "").trim().replace(/^["']|["']$/g, ""));
  }
  return { fields, body: text.slice(match[0].length) };
}

function parsePointers(text) {
  const pointers = new Map();
  const passthrough = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (line.startsWith("#")) continue;
    const match = POINTER_RE.exec(line);
    if (!match) {
      passthrough.push(line);
      continue;
    }
    const slug = match[1];
    const path = match[2] || `topics/${slug}.md`;
    const summary = (match[3] ?? "").replace(/^["']|["']$/g, "").trim();
    if (!pointers.has(slug)) pointers.set(slug, { slug, path, summary, updatedAt: "", source: "literal" });
    else if (!pointers.get(slug).summary && summary) pointers.get(slug).summary = summary;
  }
  return { pointers, passthrough };
}

async function topicTimestamp(memoryRoot, slug, path) {
  const candidates = [];
  if (memoryRoot) candidates.push(join(memoryRoot, "topics", `${slug}.md`));
  if (path) candidates.push(path);
  for (const candidate of candidates) {
    const text = await readIfExists(candidate);
    if (!text) continue;
    const { fields } = parseFrontmatter(text);
    const updatedAt = fields.get("updatedAt") ?? "";
    if (updatedAt) return updatedAt;
  }
  return "";
}

async function mergeIndex({ base, ours, theirs, memoryRoot }) {
  const parts = await Promise.all([readIfExists(base), readIfExists(ours), readIfExists(theirs)]);
  // git only runs the driver it was configured for and passes each stage on
  // its own; when a driver is called by hand the three paths can be the same.
  // Reading the file three times would hide every line the other machine has,
  // so fall back to the merge stages themselves.
  const samePath = (left, right) => left && left === right;
  const real = parts.slice();
  const repeated = [samePath(ours, theirs), samePath(ours, base), samePath(base, theirs)];
  if (repeated.some(Boolean) || parts.some(pathReadProblem)) {
    const stages = await Promise.all(
      ["1", "2", "3"].map(async (stage, index) => {
        if (!repeated[index] && parts[index] && !pathReadProblem(parts[index])) return parts[index];
        return await readMergeStage(stage).catch(() => parts[index]);
      }),
    );
    real[0] = stages[0];
    real[1] = stages[1];
    real[2] = stages[2];
  }
  const parsed = real.map(parsePointers);

  // Order: our lines first, in their order, then anything only theirs has.
  const order = [];
  const summaries = new Map();
  const paths = new Map();
  const passthrough = [];

  const take = (entry, updatedAt) => {
    const existing = summaries.get(entry.slug);
    if (existing === undefined) {
      order.push(entry.slug);
      summaries.set(entry.slug, entry.summary);
      paths.set(entry.slug, entry.path);
      return;
    }
    if (entry.summary && entry.summary !== existing) {
      // Different text for the same slug: the newer topic file wins.
      const known = summaries.get(`${entry.slug}\u0000at`) ?? "";
      if (updatedAt && (!known || updatedAt > known)) {
        summaries.set(entry.slug, entry.summary);
        summaries.set(`${entry.slug}\u0000at`, updatedAt);
      }
    }
  };

  for (const parsedPart of parsed) {
    for (const line of parsedPart.passthrough) if (!passthrough.includes(line)) passthrough.push(line);
  }

  for (const [side, parsedPart] of parsed.entries()) {
    for (const [slug, entry] of parsedPart.pointers) {
      const updatedAt = await topicTimestamp(memoryRoot, slug, entry.path);
      const isFirstSide = side === 1;
      if (!isFirstSide && order.includes(slug)) {
        take(entry, updatedAt);
        continue;
      }
      if (isFirstSide) {
        take(entry, updatedAt);
        summaries.set(`${slug}\u0000at`, updatedAt || summaries.get(`${slug}\u0000at`) || "");
      } else {
        take(entry, updatedAt);
      }
    }
  }

  const lines = [INDEX_HEADER, ""];
  // A hand call (`merge-driver index FILE FILE FILE`) can leave the stage
  // lookup with nothing to read, so a marker line may reach here. Never let
  // one into the index.
  for (const line of passthrough) {
    if (/^(<{7}|={7}|>{7}|<<<<<<<|=======|>>>>>>>)(\s|$)/.test(line)) continue;
    lines.push(line);
  }
  const sorted = [...order].sort((a, b) => {
    const left = summaries.get(`${a}\u0000at`) ?? "";
    const right = summaries.get(`${b}\u0000at`) ?? "";
    if (left !== right) return right.localeCompare(left);
    return a.localeCompare(b);
  });
  for (const slug of sorted) {
    const path = paths.get(slug) || `topics/${slug}.md`;
    const summary = summaries.get(slug) ?? "";
    lines.push(summary ? `- [${slug}](${path}): ${summary}` : `- [${slug}](${path}):`);
  }
  return { ok: true, content: `${lines.join("\n").replace(/\n+$/, "")}\n` };
}

function normalizeMergedTopic(raw) {
  let text = raw.trim();
  const fenced = /```(?:markdown|md)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced && fenced[1]) text = fenced[1].trim();
  return `${text}\n`;
}

async function callModel({ system, prompt }) {
  const baseUrl = (process.env.OPENWORK_MEMORY_SYNC_BASE_URL ?? "").replace(/\/+$/, "");
  const model = process.env.OPENWORK_MEMORY_SYNC_MODEL ?? "";
  const key = process.env.OPENWORK_MEMORY_SYNC_API_KEY ?? "";
  if (!baseUrl || !model || !key) return null;
  const timeoutMs = Number(process.env.OPENWORK_MEMORY_SYNC_TIMEOUT_MS ?? "") || 30_000;
  const url = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/v1/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => null);
  if (!response || !response.ok) return null;
  const payload = await response.json().catch(() => null);
  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : "";
  return typeof content === "string" && content.trim() ? content : null;
}

const MERGE_SYSTEM_PROMPT = `You merge two versions of one Markdown memory file.

The file starts with YAML frontmatter between --- markers, then the note itself.

Rules:
- Keep every fact from both versions. Prefer the newer value when they disagree, and never drop a detail that only one version has.
- Keep the frontmatter keys type, title and sensitive exactly as the newer version has them.
- Set updatedAt to the later of the two timestamps.
- Return the whole file, frontmatter first, then the note. Markdown only, no code fence, no commentary.`;

function buildMergePrompt({ ours, base, theirs }) {
  return [
    "The file was edited on two machines.",
    "",
    "--- version A (this machine) ---",
    ours.trim(),
    "",
    "--- version B (the other machine) ---",
    theirs.trim(),
    "",
    "--- the older common version, for reference ---",
    base.trim() || "(no common version)",
    "",
    "Return the merged file.",
  ].join("\n");
}

async function mergeTopic({ base, ours, theirs, slug }) {
  const [baseText, oursText, theirsText] = await Promise.all([
    readIfExists(base),
    readIfExists(ours),
    readIfExists(theirs),
  ]);
  const parsedOurs = parseFrontmatter(oursText);
  const parsedTheirs = parseFrontmatter(theirsText);
  if (parsedOurs.fields.get("sensitive") === "true" || parsedTheirs.fields.get("sensitive") === "true") {
    return { ok: false, reason: "sensitive" };
  }
  const raw = await callModel({
    system: MERGE_SYSTEM_PROMPT,
    prompt: buildMergePrompt({ ours: oursText, base: baseText, theirs: theirsText }),
  });
  if (!raw) return { ok: false, reason: "no-model" };

  const merged = normalizeMergedTopic(raw);
  const parsed = parseFrontmatter(merged);
  if (parsed.fields.size === 0) return { ok: false, reason: "frontmatter" };
  for (const key of ["type", "title", "sensitive"]) {
    const newer = (parsedTheirs.fields.get("updatedAt") ?? "") > (parsedOurs.fields.get("updatedAt") ?? "")
      ? parsedTheirs
      : parsedOurs;
    if (parsed.fields.get(key) !== newer.fields.get(key)) return { ok: false, reason: `field-${key}` };
  }
  if (!parsed.body.trim()) return { ok: false, reason: "empty-body" };
  if (parsed.body.trim().length < Math.max(40, Math.floor(Math.min(parsedOurs.body.trim().length, parsedTheirs.body.trim().length) * 0.5))) {
    return { ok: false, reason: "shrunk" };
  }
  void slug;
  return { ok: true, content: merged };
}

async function main() {
  loadEnvFile();
  const args = parseArgs(process.argv.slice(2));
  const kind = args.positionals[0];
  const [base, ours, theirs] = args.positionals.slice(1, 4);
  if (!kind || !ours) {
    process.stderr.write("memory-merge: usage: index|topic <base> <ours> <theirs>\n");
    process.exit(2);
  }
  // The log is the only place a skipped merge explains itself, so anything
  // human-readable goes to stderr.
  const note = (reason) => {
    process.stderr.write(`memory-merge: ${kind} not merged (${reason})\n`);
  };
  if (kind === "index") {
    const result = await mergeIndex({ base, ours, theirs, memoryRoot: args.memoryRoot || process.cwd() });
    if (!result.ok) {
      note(result.reason);
      process.exit(1);
    }
    await writeFile(ours, result.content, "utf8");
    return;
  }
  if (kind === "topic") {
    const result = await mergeTopic({ base, ours, theirs, slug: args.slug ?? "" });
    if (!result.ok) {
      note(result.reason);
      process.exit(1);
    }
    await writeFile(ours, result.content, "utf8");
    return;
  }
  process.stderr.write(`memory-merge: unknown mode ${kind}\n`);
  process.exit(2);
}

await main();
MEMORY_MERGE_JS_EOF
  chmod 0755 "$dest"
}

machine_name() {
  local name
  name="$(hostname -s 2>/dev/null || echo machine)"
  [ -n "${OPENWORK_MEMORY_SYNC_MACHINE:-}" ] && name="$OPENWORK_MEMORY_SYNC_MACHINE"
  printf '%s' "${name//[^A-Za-z0-9._-]/-}"
}

now_stamp() { date -u +%Y%m%dT%H%M%SZ; }

# ---------------------------------------------------------------------------
# Merge drivers. git hands them %O %A %B; merged text goes back in %A and the
# driver exits 0, or exits non-zero to leave the file to git.

shell_single_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\''/g")"
}

register_drivers() {
  local quoted
  quoted="$(shell_single_quote "$DRIVER_JS")"
  # The env file path lives in its own config key so spaces or quotes in it
  # never touch the shell git uses to run the driver.
  git config memorysync.envFile "$ENV_FILE"
  git config merge.memory-index.name "OpenWork memory index"
  git config merge.memory-index.driver "node $quoted index %O %A %B"
  git config merge.memory-topic.name "OpenWork memory topic"
  git config merge.memory-topic.driver "node $quoted topic %O %A %B"
}

write_gitignore() {
  local file="$MEMORY_DIR/.gitignore"
  if [ -f "$file" ] && grep -qF 'settings.json' "$file"; then
    return 0
  fi
  {
    echo ""
    echo "# openwork memory sync: per-machine and transient, never synced"
    echo "settings.json"
    echo "*.tmp"
    echo "*.md.keep"
    echo "keep/"
  } >>"$file"
}

write_gitattributes() {
  cat <<'EOF' >"$MEMORY_DIR/.gitattributes"
MEMORY.md merge=memory-index
topics/*.md merge=memory-topic
*.tmp -text
EOF
}

# The line of git's output that says what went wrong: its first fatal or error
# line, else its first line.
git_reason() {
  local line
  line="$(grep -m 1 -E '^(fatal|error|ERROR):' <<<"$1")" ||
    line="$(grep -m 1 -v '^[[:space:]]*$' <<<"$1")"
  printf '%s' "$line"
}

FETCH_ERROR=""
fetch_branch() {
  local err
  if err="$(git fetch --quiet origin 2>&1)"; then
    FETCH_ERROR=""
    return 0
  fi
  FETCH_ERROR="$(git_reason "$err")"
  return 1
}

PUSH_ERROR=""
push_branch() {
  local err
  if err="$(git push -q origin "$BRANCH" 2>&1)"; then
    PUSH_ERROR=""
    return 0
  fi
  PUSH_ERROR="$(git_reason "$err")"
  return 1
}

is_ssh_remote() {
  case "$1" in
  ssh://*) return 0 ;;
  http://* | https://* | file://* | /*) return 1 ;;
  *@*:*) return 0 ;;
  *) return 1 ;;
  esac
}

merge_origin() {
  git show-ref --verify --quiet "refs/remotes/origin/$BRANCH" || return 0
  if git merge --no-edit -q "origin/$BRANCH" >/dev/null; then
    return 0
  fi
  resolve_conflicts
  if [ -n "$(git diff --name-only --diff-filter=U)" ]; then
    die "merge left conflicts that could not be resolved"
  fi
  commit_all "merge origin/$BRANCH"
}

commit_all() {
  local message="$1"
  # Only the tracked index is staged wholesale. Topics are added by name so a
  # conflict copy sitting in the worktree is never swept in and then conflicts
  # again on the next merge.
  git add -- MEMORY.md 2>/dev/null || true
  git diff --cached --quiet || git -c user.name="$GIT_ID_NAME" -c user.email="$GIT_ID_EMAIL" \
    commit -q -m "$message" --no-verify
  stage_new_topics
  git diff --cached --quiet && return 0
  git -c user.name="$GIT_ID_NAME" -c user.email="$GIT_ID_EMAIL" \
    commit -q -m "$message" --no-verify
}

stage_new_topics() {
  local file
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    case "$(basename "$file")" in
    *.conflict-*)
      # Already committed in the same round it was created.
      git ls-files --error-unmatch -- "$file" >/dev/null 2>&1 || continue
      ;;
    esac
    git add -- "$file" 2>/dev/null || true
  done < <(git ls-files --others --exclude-standard -- topics transcripts 2>/dev/null)
}

# A conflicted index is normal here: the topic driver exits non-zero when it
# cannot merge, which means git keeps its own markers in the file. Keep our
# version as the topic and store theirs next to it, with an index line, so
# nothing is lost and the user can settle it in Settings > Memory.
#
# Neither version can be read out of the file at this point: git replaced it
# with conflict markers. Both come back from the index stages, stage 2 being
# ours and stage 3 theirs.
conflict_side() {
  local file="$1" stage="$2"
  if [ -n "$REL_PATH" ] && git cat-file -e ":$stage:$REL_PATH" 2>/dev/null; then
    git show ":$stage:$REL_PATH"
  elif [ "$stage" = "2" ] && [ -f "$MEMORY_DIR/$file" ]; then
    cat "$MEMORY_DIR/$file"
  else
    return 1
  fi
}

resolve_conflicts() {
  local file slug machine theirs_copy resolved
  REL_PATH=""
  for file in $(git diff --name-only --diff-filter=U); do
    REL_PATH="$file"
    resolved=0
    case "$file" in
    MEMORY.md)
      local tmp_base tmp_ours tmp_theirs
      tmp_base="$(mktemp)"; tmp_ours="$(mktemp)"; tmp_theirs="$(mktemp)"
      conflict_side "$file" 1 >"$tmp_base" || true
      conflict_side "$file" 2 >"$tmp_ours" || cp "$MEMORY_DIR/$file" "$tmp_ours" 2>/dev/null || true
      conflict_side "$file" 3 >"$tmp_theirs" || true
      if node "$DRIVER_JS" index "$tmp_base" "$tmp_ours" "$tmp_theirs" >/dev/null 2>&1; then
        cp "$tmp_ours" "$MEMORY_DIR/$file"
      else
        conflict_side "$file" 2 >"$MEMORY_DIR/$file" || true
      fi
      rm -f "$tmp_base" "$tmp_ours" "$tmp_theirs"
      resolved=1
      ;;
    topics/*.md)
      slug="$(basename "$file" .md)"
      machine="$(machine_name)"
      theirs_copy="topics/$slug.conflict-$machine-$(now_stamp).md"
      # %B is gone by now, so recover the other machine's version from git.
      conflict_side "$file" 3 >"$MEMORY_DIR/$theirs_copy" ||
        log "kept only this machine's version of $slug; the other side could not be read"
      conflict_side "$file" 2 >"$MEMORY_DIR/$file" || true
      append_pointer "$theirs_copy"
      git add -- "$file" "$theirs_copy" MEMORY.md
      log "kept both versions of $slug: $theirs_copy"
      continue
      ;;
    transcripts/*)
      log "kept $file from this machine"
      conflict_side "$file" 2 >"$MEMORY_DIR/$file" || true
      resolved=1
      ;;
    *)
      if git checkout --theirs -- "$file" 2>/dev/null; then
        resolved=1
      fi
      ;;
    esac
    [ "$resolved" -eq 1 ] && git add -- "$file"
  done
}

append_pointer() {
  local file="$1"
  local name summary
  name="$(basename "$file")"
  summary="$(grep -m1 '^summary:' "$MEMORY_DIR/$file" 2>/dev/null | sed 's/^summary:[[:space:]]*//; s/^"//; s/"$//')"
  [ -n "$summary" ] || summary="kept from this machine when two changes could not be merged"
  printf '%s\n' "- [$name]($file): $summary" >>"$MEMORY_DIR/MEMORY.md"
}

cmd_run() {
  [ -d "$MEMORY_DIR/.git" ] || die "$MEMORY_DIR is not a synced memory folder; run setup first"
  cd "$MEMORY_DIR"

  local machine
  machine="$(machine_name)"
  export OPENWORK_MEMORY_SYNC_MACHINE="$machine"

  commit_all "memory sync: local changes from $machine $(now_stamp)"

  if ! fetch_branch; then
    log "remote unreachable (${FETCH_ERROR:-no reason given}); ${machine} keeps its commit and retries on the next run"
    return 0
  fi
  merge_origin

  if ! push_branch; then
    log "push failed (${PUSH_ERROR:-no reason given}); will retry on the next run"
    return 0
  fi

  if fetch_branch; then
    merge_origin
    push_branch || log "push failed (${PUSH_ERROR:-no reason given}); will retry on the next run"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Writes the systemd service and timer for the installed launcher. Root gets a
# system unit that runs as the openwork user, a normal account gets a user unit.
install_timer() {
  local unit_dir state_dir service_group
  [ -x "$LAUNCHER" ] || die "launcher is not executable: $LAUNCHER"

  if [ "$ADMIN" -eq 1 ]; then
    unit_dir="/etc/systemd/system"
    state_dir="/var/lib/$TIMER_NAME"
    service_group="$(id -gn "$SERVICE_USER")"
    install -d -m 0755 "$state_dir"
    chown "$SERVICE_USER:$service_group" "$state_dir"
    cat >"$unit_dir/$TIMER_NAME.service" <<EOF
[Unit]
Description=Sync the OpenWork memory folder through git
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$SERVICE_USER
Group=$service_group
ExecStart=$LAUNCHER run
Environment=OPENWORK_MEMORY_SYNC_STATE_DIR=$state_dir
Environment=OPENWORK_MEMORY_SYNC_LOCK_DIR=$state_dir
Nice=10
EOF
  else
    unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/$TIMER_NAME"
    install -d -m 0755 "$unit_dir" "$state_dir"
    cat >"$unit_dir/$TIMER_NAME.service" <<EOF
[Unit]
Description=Sync the OpenWork memory folder through git
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$LAUNCHER run
Environment=OPENWORK_MEMORY_SYNC_STATE_DIR=$state_dir
Nice=10
EOF
  fi

  cat >"$unit_dir/$TIMER_NAME.timer" <<EOF
[Unit]
Description=Run the OpenWork memory sync every five minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true
Unit=$TIMER_NAME.service

[Install]
WantedBy=timers.target
EOF

  if [ "$ADMIN" -eq 1 ]; then
    systemctl daemon-reload
    systemctl enable --now "$TIMER_NAME.timer"
    log "installed $unit_dir/$TIMER_NAME.timer"
  else
    systemctl --user daemon-reload
    systemctl --user enable --now "$TIMER_NAME.timer"
    log "installed $unit_dir/$TIMER_NAME.timer"
    log "to let it run at boot before you log in: sudo loginctl enable-linger $(id -un)"
  fi
}

setup_repo() {
  local remote="$ARG_REMOTE" existing=0
  local probe
  mkdir -p "$MEMORY_DIR" "$MEMORY_DIR/topics" "$MEMORY_DIR/transcripts"

  if [ -d "$MEMORY_DIR/.git" ]; then
    cd "$MEMORY_DIR"
    if git remote get-url origin >/dev/null 2>&1; then
      [ "$(git remote get-url origin)" = "$remote" ] || git remote set-url origin "$remote"
    else
      git remote add origin "$remote"
    fi
    log "reusing the git repo already in $MEMORY_DIR"
  else
    cd "$MEMORY_DIR"
    for probe in MEMORY.md topics transcripts; do
      [ -e "$probe" ] && existing=1
    done
    git init -q -b "$BRANCH"
    git remote add origin "$remote"
    if [ "$existing" -eq 1 ]; then
      log "keeping the memory already in $MEMORY_DIR and merging it with the remote"
    fi
  fi

  git symbolic-ref --quiet HEAD >/dev/null || git checkout -q -b "$BRANCH"

  if is_ssh_remote "$remote"; then
    git config core.sshCommand "ssh -i $(shell_single_quote "$SSH_KEY") -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
  else
    git config --unset core.sshCommand 2>/dev/null || true
  fi

  write_gitignore
  write_gitattributes
  register_drivers
  git config user.name "$GIT_ID_NAME"
  git config user.email "$GIT_ID_EMAIL"
  git config pull.rebase false
  git config commit.gpgsign false
  git config core.autocrlf false
  git config rerere.enabled false

  [ -f "$MEMORY_DIR/MEMORY.md" ] || printf '# Memory\n' >"$MEMORY_DIR/MEMORY.md"
  touch "$MEMORY_DIR/transcripts/.keep"

  commit_all "memory sync: memory on this machine"

  if fetch_branch; then
    merge_origin
    push_branch ||
      log "could not push yet (${PUSH_ERROR:-no reason given}); the timer will retry"
  else
    log "remote unreachable (${FETCH_ERROR:-no reason given}); the timer will push when it is"
  fi

  echo ""
  echo "memory folder: $MEMORY_DIR"
  echo "remote:        $remote"
  echo "branch:        $BRANCH"
  echo "topics now:    $(grep -c '^- \[' "$MEMORY_DIR/MEMORY.md" 2>/dev/null || true)"
}

# A deploy key for the account that runs the sync. ssh only tries its default
# key names, so git is pointed at this one with core.sshCommand.
ensure_ssh_key() {
  is_ssh_remote "$ARG_REMOTE" || return 0
  if [ ! -f "$SSH_KEY" ]; then
    command -v ssh-keygen >/dev/null 2>&1 ||
      die "ssh-keygen is not installed (openssh), so no deploy key can be made for $ARG_REMOTE"
    if [ "$ADMIN" -eq 1 ]; then
      install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0700 "$(dirname "$SSH_KEY")"
      runuser -u "$SERVICE_USER" -- ssh-keygen -q -t ed25519 -N '' -f "$SSH_KEY" -C "$(hostname -s)-$SERVICE_USER-openwork-memory"
    else
      install -d -m 0700 "$(dirname "$SSH_KEY")"
      ssh-keygen -q -t ed25519 -N '' -f "$SSH_KEY" -C "$(hostname -s)-$SERVICE_USER-openwork-memory"
    fi
    log "created deploy key $SSH_KEY"
  fi
  echo ""
  echo "Add this key to the memory repo: Settings > Deploy keys > Add deploy key,"
  echo "and tick 'Allow write access'. Sync starts working once it's added."
  echo ""
  cat "$SSH_KEY.pub"
  echo ""
}

cmd_setup() {
  if [ "$ADMIN" -eq 1 ]; then
    install -d -m 0750 "$(dirname "$ENV_FILE")"
    if [ ! -f "$ENV_FILE" ]; then
      cat >"$ENV_FILE" <<'EOF'
# Optional. Without these, two edits to the same topic keep both copies
# instead of asking a model to merge them. Any OpenAI-compatible endpoint works.
# OPENWORK_MEMORY_SYNC_BASE_URL=https://openrouter.ai/api/v1
# OPENWORK_MEMORY_SYNC_MODEL=google/gemini-2.0-flash-lite-001
# OPENWORK_MEMORY_SYNC_API_KEY=
EOF
      chown "root:$SERVICE_GROUP" "$ENV_FILE"
      chmod 0640 "$ENV_FILE"
    fi
  elif [ ! -f "$ENV_FILE" ]; then
    install -d -m 0700 "$(dirname "$ENV_FILE")"
    install -m 0600 /dev/null "$ENV_FILE"
  fi

  install -d -m 0755 "$LAUNCHER_DIR"
  install -m 0755 "$SELF" "$LAUNCHER"
  DRIVER_JS="$LAUNCHER_DIR/driver/memory-merge.mjs"
  write_driver "$DRIVER_JS"

  ensure_ssh_key

  if [ "$ADMIN" -eq 1 ]; then
    # Everything inside the memory folder belongs to the service user: the
    # OpenWork server writes there as that user, and so does the timer.
    # A folder left behind by an earlier root run is handed back first.
    [ ! -e "$MEMORY_DIR" ] || chown -R "$SERVICE_USER:$SERVICE_GROUP" "$MEMORY_DIR"
    cd /
    runuser -u "$SERVICE_USER" -- mkdir -p "$MEMORY_DIR" ||
      die "$SERVICE_USER cannot create $MEMORY_DIR"
    runuser -u "$SERVICE_USER" -- env HOME="$SERVICE_HOME" \
      OPENWORK_MEMORY_SYNC_ENV_FILE="$ENV_FILE" OPENWORK_MEMORY_SYNC_SSH_KEY="$SSH_KEY" \
      "$LAUNCHER" setup-repo "$ARG_REMOTE" "$MEMORY_DIR"
  else
    setup_repo
  fi

  echo "model env:     write OPENWORK_MEMORY_SYNC_BASE_URL/MODEL/API_KEY into $ENV_FILE (optional)"
  echo "timer:         $TIMER_NAME, every 5 minutes and at boot"
  install_timer
}

# ---------------------------------------------------------------------------
load_env

case "$MODE" in
setup)
  cmd_setup
  ;;
setup-repo)
  setup_repo
  ;;
run)
  cmd_run
  ;;
esac
