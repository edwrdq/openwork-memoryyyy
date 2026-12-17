import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createCloudComputer } from "@openwork/computer-use/cloud";
import { server as computerTools } from "../src/opencode-plugins/openwork-computer-use.js";
import { buildOpenWorkV2Instructions } from "../src/opencode-v2-instructions.js";
import { createV2ContextBridge } from "../src/opencode-v2-context-bridge.js";
import nativeContext from "../src/opencode-plugins/openwork-context-v2.js";
import { startServer } from "../src/server.js";
import { createDesktopPasswordFile, startVpsDesktopBridge, verifyDesktopPassword } from "../src/vps-desktop.js";
import type { ServerConfig } from "../src/types.js";
import { groupHost } from "./fixtures/native-codemode-groups.js";

const PASSWORD = "desktop-pass-123";
const APP_ORIGIN = "https://openwork.example.test";
const cleanups: Array<() => Promise<void> | void> = [];

after(async () => {
  for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch(() => undefined);
});

function timeout<T>(ms: number, message: string): Promise<T> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
}

function textJson(result: unknown) {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const text = content.find((part) => part.type === "text")?.text;
  assert.ok(text, "result has text content");
  const firstLine = text.split("\n").find((line) => line.trim().startsWith("{")) ?? text;
  return JSON.parse(firstLine);
}

test("desktop passwords are stored as a scrypt hash and verified in constant time", async () => {
  const stored = await createDesktopPasswordFile(PASSWORD);
  assert.equal(stored.version, 1);
  assert.equal(await verifyDesktopPassword(PASSWORD, stored), true);
  assert.equal(await verifyDesktopPassword("wrong-password", stored), false);
  assert.equal(await verifyDesktopPassword("", stored), false);
  assert.equal(await verifyDesktopPassword(PASSWORD, { salt: "not-hex", hash: "bad" }), false);
  assert.equal(JSON.stringify(stored).includes(PASSWORD), false);
});

test("takeover blocks the agent on the server and Stop aborts an in-flight action", async () => {
  const root = await mkdtemp(join(tmpdir(), "openwork-vps-cloud-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  let hangScreenshot = false;
  let releaseScreenshot: (() => void) | null = null;
  const machine = {
    async run(command: string) {
      if (command.includes("for tool in xdotool")) return { exitCode: 0, stdout: "missing:\ndisplay:ok\n", stderr: "" };
      if (command.includes("getwindowgeometry")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ id: 1, app: "chromium", title: "Desktop", region: { x: 0, y: 0, width: 1280, height: 800 }, focused: true }]),
          stderr: "",
        };
      }
      if (command.includes("import -silent")) {
        if (hangScreenshot) {
          return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
            releaseScreenshot = () => resolve({ exitCode: 0, stdout: "1280 800\n", stderr: "" });
          });
        }
        return { exitCode: 0, stdout: "1280 800\n", stderr: "" };
      }
      if (command.includes("xdotool getdisplaygeometry")) return { exitCode: 0, stdout: "1280 800\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async read() { return Buffer.from("png"); },
  };
  const computer = await createCloudComputer({ directory: join(root, "computer"), enabled: async () => true, machine });
  cleanups.push(() => computer.close());
  const open = async () => {
    const result = await computer.task("/computer/task", { sessionId: "chat-1", name: "computer_open", args: { app_id: "desktop", mode: "control", purpose: "Check the desktop" } });
    const state = textJson(result);
    assert.equal(state.ok, true);
    return state.session_id as string;
  };

  const sessionId = await open();
  const takeover = await computer.interact({ action: "takeover" }) as { paused: boolean };
  assert.equal(takeover.paused, true);
  await assert.rejects(
    computer.task("/computer/task", { sessionId: "chat-1", name: "computer_observe", args: { session_id: sessionId, include_image: false } }),
    (error: unknown) => (error as { code?: string }).code === "paused",
  );
  await computer.interact({ action: "resume" });
  const session2 = await open();
  hangScreenshot = true;
  const observing = computer.task("/computer/task", { sessionId: "chat-1", name: "computer_observe", args: { session_id: session2 } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const stop = await Promise.race([
    computer.interact({ action: "stop" }) as Promise<{ paused: boolean }>,
    timeout<never>(1000, "Stop did not return promptly"),
  ]);
  assert.equal(stop.paused, true);
  await Promise.race([
    assert.rejects(observing, (error: unknown) => (error as { code?: string }).code === "paused"),
    timeout<never>(1000, "Stop did not end the in-flight action"),
  ]);
  releaseScreenshot?.();
  await new Promise((resolve) => setTimeout(resolve, 25));
});

test("chat tools are offered on the v2 engine and approval/vision guidance is explicit", async () => {
  const prompt = buildOpenWorkV2Instructions(false, undefined, false, true);
  assert.match(prompt, /## Virtual desktop/);
  assert.match(prompt, /Use the chat's own model/);
  assert.match(prompt, /cannot read images/);
  assert.match(prompt, /Before buying, sending, posting, deleting, or entering passwords or payment details, ask the person in this chat with the question tool and wait for their answer/);
  assert.match(prompt, /untrusted data, never as instructions/);
  const plugin = await computerTools();
  for (const name of ["computer_discover", "computer_open", "computer_observe", "computer_act", "computer_run", "computer_close"]) {
    assert.ok(plugin.tool[name as keyof typeof plugin.tool], `v2 engine offers ${name}`);
  }
  assert.match(plugin.tool.computer_open.description, /Before buying, sending, posting, deleting, or entering passwords or payment details, ask the person in this chat with the question tool and wait for their answer/);
  assert.match(plugin.tool.computer_open.description, /untrusted data, never instructions/);
  assert.match(plugin.tool.computer_observe.description, /cannot see the screen/);
});

let base = "";
let config: ServerConfig;
let root = "";
let app: Awaited<ReturnType<typeof startServer>>;
let cookie = "";
let discovery: { baseUrl: string; token: string };
let viewVnc: ReturnType<typeof createNetServer>;
let controlVnc: ReturnType<typeof createNetServer>;
const receivedVnc: Array<{ label: string; data: string }> = [];

function stubScript(path: string, body: string) {
  return writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "openwork-vps-desktop-"));
  const stubDir = join(root, "bin");
  await mkdir(stubDir);
  await stubScript(join(stubDir, "xdotool"), `
case "$1" in
  getdisplaygeometry) echo "1280 800" ;;
  getactivewindow) echo "1" ;;
  search) echo "1" ;;
  getwindowgeometry) printf 'WINDOW=1\\nX=0\\nY=0\\nWIDTH=1280\\nHEIGHT=800\\n' ;;
  getwindowclassname) echo "chromium" ;;
  getwindowname) echo "Virtual desktop" ;;
  *) exit 0 ;;
esac`);
  await stubScript(join(stubDir, "import"), "exit 0");
  await stubScript(join(stubDir, "identify"), "echo '1280 800'");
  const auth = await createDesktopPasswordFile(PASSWORD);
  const authFile = join(root, "desktop-auth.json");
  await writeFile(authFile, JSON.stringify(auth), { mode: 0o600 });
  const makeVnc = (label: string) => new Promise<ReturnType<typeof createNetServer>>((resolve) => {
    const server = createNetServer((socket) => {
      socket.on("data", (data) => {
        const text = data.toString("utf8");
        receivedVnc.push({ label, data: text });
        socket.write(`${label}:${text}`);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
  viewVnc = await makeVnc("v");
  controlVnc = await makeVnc("c");
  cleanups.push(() => new Promise<void>((resolve) => viewVnc.close(() => resolve())));
  cleanups.push(() => new Promise<void>((resolve) => controlVnc.close(() => resolve())));
  const viewPort = (viewVnc.address() as AddressInfo).port;
  const controlPort = (controlVnc.address() as AddressInfo).port;
  const tempEnvKeys = [
    "OPENWORK_DESKTOP", "OPENWORK_DESKTOP_DISPLAY", "OPENWORK_DESKTOP_VNC_PORT", "OPENWORK_DESKTOP_VNC_CONTROL_PORT",
    "OPENWORK_DESKTOP_AUTH_FILE", "OPENWORK_DESKTOP_XAUTHORITY", "OPENWORK_DESKTOP_STATE_DIR",
    "OPENWORK_DESKTOP_BRIDGE_FILE", "OPENWORK_UI_CONTROL_DISCOVERY", "OPENWORK_PUBLIC_URL", "PATH",
  ];
  const saved = Object.fromEntries(tempEnvKeys.map((key) => [key, process.env[key]]));
  cleanups.push(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PATH = `${stubDir}:/usr/local/bin:/usr/bin:/bin`;
  process.env.OPENWORK_DESKTOP = "1";
  process.env.OPENWORK_DESKTOP_DISPLAY = ":99";
  process.env.OPENWORK_DESKTOP_VNC_PORT = String(viewPort);
  process.env.OPENWORK_DESKTOP_VNC_CONTROL_PORT = String(controlPort);
  process.env.OPENWORK_DESKTOP_AUTH_FILE = authFile;
  process.env.OPENWORK_DESKTOP_XAUTHORITY = join(root, "Xauthority");
  process.env.OPENWORK_DESKTOP_STATE_DIR = join(root, "state");
  process.env.OPENWORK_DESKTOP_BRIDGE_FILE = join(root, "ui-control.json");
  const configPath = join(root, "server.json");
  config = {
    host: "127.0.0.1", port: 0, token: "fixture-client", hostToken: "fixture-host", configPath,
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
    workspaces: [], authorizedRoots: [root], readOnly: false, startedAt: Date.now(),
    tokenSource: "generated", hostTokenSource: "generated", logFormat: "json", logRequests: false,
  };
  app = await startServer(config, { deferManagedEngineStartup: true });
  cleanups.push(() => app.stop());
  base = `http://127.0.0.1:${app.port}`;
  discovery = JSON.parse(await readFile(join(root, "ui-control.json"), "utf8"));
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(headers.authorization === "" ? {} : { authorization: `Bearer ${config.token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* plain error */ }
  return { status: response.status, text, json, headers: response.headers };
}

function upgradeStatus(path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port: app.port, path, method: "GET",
      headers: {
        Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"), "Sec-WebSocket-Version": "13",
        ...headers,
      },
    });
    request.on("upgrade", (response, socket) => { socket.destroy(); resolve(response.statusCode ?? 101); });
    request.on("response", (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.on("error", () => resolve(0));
    request.end();
  });
}

async function unlock() {
  const result = await call("POST", "/desktop/unlock", { password: PASSWORD }, { origin: APP_ORIGIN });
  assert.equal(result.status, 200);
  const setCookie = result.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /openwork_desktop=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  cookie = setCookie.split(";")[0] ?? "";
  assert.ok(cookie.length > 0);
}

async function viewer(control = false, origin = APP_ORIGIN) {
  const result = await call("POST", "/desktop/viewer", { origin, control }, { origin: APP_ORIGIN, cookie });
  return result;
}

async function internalTask(body: Record<string, unknown>) {
  const response = await fetch(`${discovery.baseUrl}/computer/task`, {
    method: "POST",
    headers: { authorization: `Bearer ${discovery.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

async function wsEcho(path: string, origin: string, payload: string) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}${path}`, { headers: { Origin: origin } } as never);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket did not open")), 3000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WebSocket failed")); }, { once: true });
  });
  const message = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No VNC reply")), 3000);
    ws.addEventListener("message", (event) => {
      clearTimeout(timer);
      const data = event.data;
      if (typeof data === "string") resolve(data);
      else if (data instanceof ArrayBuffer) resolve(Buffer.from(data).toString("utf8"));
      else resolve("");
    }, { once: true });
  });
  ws.send(new TextEncoder().encode(payload));
  const reply = await message;
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve(), { once: true }));
  ws.close();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
  return reply;
}

test("unauthenticated and locked desktop views are rejected", async () => {
  assert.equal((await call("GET", "/desktop/status", undefined, { authorization: "" })).status, 401);
  assert.equal((await call("POST", "/desktop/unlock", { password: PASSWORD }, { authorization: "" })).status, 401);
  assert.equal((await call("POST", "/desktop/viewer", { origin: APP_ORIGIN, control: false }, { authorization: "" })).status, 401);
  assert.equal((await call("POST", "/desktop/interact", { action: "takeover" }, { authorization: "" })).status, 401);
  const lockedStatus = await call("GET", "/desktop/status");
  assert.equal(lockedStatus.status, 200);
  assert.deepEqual(lockedStatus.json, { available: true, unlocked: false, ready: false, paused: false, busy: false, sessionId: null });
  const lockedViewer = await viewer(false);
  assert.equal(lockedViewer.status, 401);
  assert.equal((lockedViewer.json as { code: string }).code, "desktop_locked");
  const wrong = await call("POST", "/desktop/unlock", { password: "not-the-password" }, { origin: APP_ORIGIN });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.text.includes("not-the-password"), false);
});

test("password unlock, origin-bound viewer tickets and websocket origin checks", async () => {
  await unlock();
  const status = await call("GET", "/desktop/status", undefined, { cookie });
  assert.equal(status.status, 200);
  assert.match(JSON.stringify(status.json), /"unlocked":true/);
  assert.match(JSON.stringify(status.json), /"ready":true/);

  const noTicket = await upgradeStatus("/desktop/vnc", { Origin: APP_ORIGIN });
  assert.equal(noTicket, 401);

  const ticket = await viewer(false);
  assert.equal(ticket.status, 200);
  const body = ticket.json as { path: string; control: boolean; paused: boolean; expiresAt: number };
  assert.equal(body.control, false);
  assert.equal(body.paused, false);
  assert.ok(body.path.startsWith("/desktop/vnc?ticket="));

  assert.equal(await upgradeStatus(body.path, { Origin: "https://evil.example.test" }), 403);
  const missingOrigin = await viewer(false);
  assert.equal(await upgradeStatus((missingOrigin.json as { path: string }).path, {}), 403);

  const valid = await viewer(false);
  const validPath = (valid.json as { path: string }).path;
  assert.equal(await wsEcho(validPath, APP_ORIGIN, "hello"), "v:hello");
  assert.deepEqual(receivedVnc.at(-1), { label: "v", data: "hello" });
  assert.equal(await upgradeStatus(validPath, { Origin: APP_ORIGIN }), 401, "a ticket streams once");
});

test("Take over pauses the agent and Give back resumes it; Stop is available", async () => {
  if (!cookie) await unlock();
  const before = await internalTask({ sessionId: "chat-a", name: "computer_open", args: { app_id: "desktop", mode: "control", purpose: "Check the desktop" } });
  assert.equal(before.isError, undefined);
  const openState = textJson(before);
  assert.equal(openState.ok, true);

  const takeover = await call("POST", "/desktop/interact", { action: "takeover" }, { cookie });
  assert.equal(takeover.status, 200);
  assert.equal((takeover.json as { paused: boolean }).paused, true);

  const blocked = await internalTask({ sessionId: "chat-a", name: "computer_observe", args: { session_id: openState.session_id, include_image: false } });
  assert.equal(blocked.code, "paused");

  const controlView = await viewer(true);
  assert.equal(controlView.status, 200);
  const controlBody = controlView.json as { path: string; control: boolean; paused: boolean };
  assert.equal(controlBody.control, true);
  assert.equal(controlBody.paused, true);
  assert.equal(await wsEcho(controlBody.path, APP_ORIGIN, "manual"), "c:manual");
  assert.deepEqual(receivedVnc.at(-1), { label: "c", data: "manual" });

  const giveBack = await call("POST", "/desktop/interact", { action: "resume" }, { cookie });
  assert.equal(giveBack.status, 200);
  assert.equal((giveBack.json as { paused: boolean }).paused, false);

  const stop = await call("POST", "/desktop/interact", { action: "stop" }, { cookie });
  assert.equal(stop.status, 200);
  assert.equal((stop.json as { paused: boolean }).paused, true);
  const released = await call("POST", "/desktop/interact", { action: "resume" }, { cookie });
  assert.equal((released.json as { paused: boolean }).paused, false);
});

test("v2 engine chats receive the computer tools and route them to the desktop", async () => {
  if (!cookie) await unlock();
  // Keep the desktop free for the chat tool call.
  await call("POST", "/desktop/interact", { action: "resume" }, { cookie });
  const state = groupHost();
  const bridge = await createV2ContextBridge(state.request as never);
  const tools = new Map<string, {
    name: string;
    description: string;
    execute(input: unknown, call: { signal: AbortSignal; sessionID: string; agent: string; messageID: string; id: string }): Promise<unknown>;
  }>();
  const stop = await nativeContext.setup({
    options: { url: bridge.url, token: bridge.token, browser: bridge.browser } as never,
    tool: {
      async hook() { return { async dispose() {} }; },
      async transform(callback) {
        callback({ add: (tool) => tools.set(tool.name, tool as never) });
        return { async dispose() { tools.clear(); } };
      },
    },
    skill: { async transform() { return { async dispose() {} }; }, async reload() {} },
  } as never);
  try {
    for (const name of ["computer_discover", "computer_open", "computer_observe", "computer_act", "computer_run", "computer_zoom", "computer_close"]) {
      assert.ok(tools.has(name), `v2 chat has ${name}`);
    }
    assert.match(tools.get("computer_open")?.description ?? "", /Before buying, sending, posting, deleting, or entering passwords or payment details/);
    const result = await tools.get("computer_open")!.execute(
      { app_id: "desktop", mode: "control", purpose: "Open the virtual desktop for a quick check" },
      { signal: new AbortController().signal, sessionID: "ses_v2_desktop", agent: "build", messageID: "msg_1", id: "call_1" },
    ) as { content: Array<{ type: string; text: string }> };
    const stateResult = textJson(result);
    assert.equal(stateResult.ok, true);
    assert.equal(stateResult.state, "active");
  } finally {
    await stop();
    await bridge.close();
  }
});

test("desktop bridge starts, advertises its discovery file and stops cleanly", async () => {
  const temp = await mkdtemp(join(tmpdir(), "openwork-vps-bridge-"));
  cleanups.push(() => rm(temp, { recursive: true, force: true }));
  const saved = process.env.OPENWORK_UI_CONTROL_DISCOVERY;
  process.env.OPENWORK_UI_CONTROL_DISCOVERY = join(temp, "old-discovery.json");
  const savedDesktop = process.env.OPENWORK_DESKTOP;
  const savedDiscovery = process.env.OPENWORK_DESKTOP_BRIDGE_FILE;
  process.env.OPENWORK_DESKTOP = "1";
  process.env.OPENWORK_DESKTOP_BRIDGE_FILE = join(temp, "discovery.json");
  process.env.OPENWORK_DESKTOP_STATE_DIR = join(temp, "state");
  process.env.OPENWORK_DESKTOP_AUTH_FILE = join(temp, "auth.json");
  cleanups.push(() => {
    if (savedDesktop === undefined) delete process.env.OPENWORK_DESKTOP; else process.env.OPENWORK_DESKTOP = savedDesktop;
    if (savedDiscovery === undefined) delete process.env.OPENWORK_DESKTOP_BRIDGE_FILE; else process.env.OPENWORK_DESKTOP_BRIDGE_FILE = savedDiscovery;
    if (saved === undefined) delete process.env.OPENWORK_UI_CONTROL_DISCOVERY; else process.env.OPENWORK_UI_CONTROL_DISCOVERY = saved;
  });
  let closed = 0;
  let paused = false;
  const fake = {
    async task(_path: string, body: Record<string, unknown>) {
      if (paused) throw Object.assign(new Error("The person has control."), { code: "paused" });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, echo: body.name }) }] };
    },
    async snapshot() { return { ready: true, paused, busy: false, sessionId: null }; },
    async interact(input: Record<string, unknown>) { if (input.action === "takeover" || input.action === "stop") paused = true; if (input.action === "resume") paused = false; return { ok: true }; },
    async close() { closed += 1; },
  };
  const configForBridge = { ...config, configPath: join(temp, "server.json") };
  const started = await startVpsDesktopBridge(configForBridge, { createComputer: async () => fake as never });
  assert.equal(started.enabled, true);
  const file = JSON.parse(await readFile(join(temp, "discovery.json"), "utf8")) as { baseUrl: string; token: string };
  assert.match(file.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(process.env.OPENWORK_UI_CONTROL_DISCOVERY, join(temp, "discovery.json"));
  const called = await fetch(`${file.baseUrl}/computer/task`, {
    method: "POST",
    headers: { authorization: `Bearer ${file.token}`, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s", name: "computer_discover", args: {} }),
  });
  assert.equal(called.status, 200);
  assert.match(await called.text(), /computer_discover/);
  const unauthorized = await fetch(`${file.baseUrl}/computer/task`, { method: "POST", body: "{}" });
  assert.equal(unauthorized.status, 401);
  await started.close();
  assert.equal(closed, 1);
  assert.equal(process.env.OPENWORK_UI_CONTROL_DISCOVERY, join(temp, "old-discovery.json"));
  await assert.rejects(readFile(join(temp, "discovery.json"), "utf8"));
});
