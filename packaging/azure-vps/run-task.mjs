// Starts one scheduled task as a normal OpenWork chat on the local server:
//   node run-task.mjs <task-name>
// Reads the prompt from $OPENWORK_TASKS_DIR/<task-name>.prompt, opens a chat
// through the same native v2 engine calls the web client uses, and exits once
// the server has accepted the prompt. The agent keeps working on the server;
// the chat appears in the web UI like any other, and the memory plugin reads
// and writes ~/.openwork/memory as it does for chats you start yourself.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const TASK_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const READY_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

const name = process.argv[2] ?? "";
if (!TASK_NAME.test(name)) fail(`usage: run-task.mjs <task-name> (lowercase letters, digits and dashes; got "${name}")`);

const base = `http://127.0.0.1:${process.env.OPENWORK_PORT || "8787"}`;
const token = process.env.OPENWORK_TOKEN?.trim();
if (!token) fail("OPENWORK_TOKEN is not set; run this through openwork-task@<name>.service");
const tasksDir = process.env.OPENWORK_TASKS_DIR || "/etc/openwork/tasks";
const workspaceDir = process.env.OPENWORK_WORKSPACE || "/home/openwork/workspace";
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

function fail(message) {
  console.error(`[openwork-task] ${message}`);
  process.exit(1);
}

async function call(method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* reported below */ }
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${text.slice(0, 300)}`);
  return json;
}

async function until(label, check) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  fail(`${label} was not ready within ${READY_TIMEOUT_MS / 60_000} minutes${lastError ? ` (${lastError})` : ""}`);
}

function parseModel(value) {
  const [providerID, ...rest] = (value ?? "").trim().split("/");
  const modelID = rest.join("/");
  return providerID && modelID ? { providerID, modelID } : null;
}

const prompt = (await readFile(join(tasksDir, `${name}.prompt`), "utf8").catch(() => fail(`no prompt at ${join(tasksDir, `${name}.prompt`)}`))).trim();
if (!prompt) fail(`${name}.prompt is empty`);

await until("the OpenWork server", async () => (await call("GET", "/health"))?.ok !== false);

const workspaces = (await call("GET", "/workspaces"))?.items ?? [];
const workspace = workspaces.find((item) => item.path === workspaceDir) ?? workspaces[0];
if (!workspace?.id) fail("the server has no workspace");

await until("the agent engine", async () => {
  const status = await call("GET", "/experimental/engine-v2-preview/status");
  return status?.running === true && status?.chatRouting === true;
});

const configured = (await call("GET", `/workspace/${encodeURIComponent(workspace.id)}/default-model`))?.model;
const model = configured?.providerID && configured?.modelID
  ? { providerID: configured.providerID, modelID: configured.modelID, variant: configured.variant }
  : parseModel(process.env.OPENWORK_TASK_MODEL);
if (!model) {
  fail("no model to run with: pick a default model in the web UI, or set OPENWORK_TASK_MODEL=provider/model in /etc/openwork/openwork.env");
}

const sessions = `/workspace/${encodeURIComponent(workspace.id)}/opencode2/api/session`;
const stamp = new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const created = await call("POST", sessions, {
  title: `Scheduled: ${name} (${stamp})`,
  location: { directory: workspace.path || workspaceDir },
});
const sessionId = created?.data?.id;
if (!sessionId) fail(`the server did not return a chat id: ${JSON.stringify(created).slice(0, 300)}`);
const session = `${sessions}/${encodeURIComponent(sessionId)}`;

await call("POST", `${session}/model`, {
  model: { providerID: model.providerID, id: model.modelID, ...(model.variant ? { variant: model.variant } : {}) },
});
await call("POST", `${session}/prompt`, { text: prompt, delivery: "steer" });

console.log(`[openwork-task] ${name}: started chat ${sessionId} with ${model.providerID}/${model.modelID}`);
