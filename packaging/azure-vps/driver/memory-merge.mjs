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
