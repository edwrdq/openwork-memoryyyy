import { execFile } from "node:child_process";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { createCloudComputer } from "@openwork/computer-use/cloud";
import { ApiError } from "./errors.js";
import { serve } from "./serve-node.js";
import { addRoute, type RequestContext, type Route } from "./routes/registry.js";
import type { ServerConfig, TokenScope } from "./types.js";
import { touchCloudComputerActivity } from "./cloud-computer-activity.js";
import { runtimeStorageDir } from "./runtime-db.js";
import { acceptWebSocket, rejectWebSocketUpgrade, type WebSocketConnection } from "./websocket.js";

export type VpsDesktopStatus = { ready: boolean; paused: boolean; busy: boolean; sessionId: string | null };
export type VpsDesktopComputer = {
  task(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  snapshot(): Promise<VpsDesktopStatus>;
  interact(input: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
};

export type DesktopPasswordFile = { version: 1; salt: string; hash: string };

const SCRYPT_KEYLEN = 32;
const SESSION_MS = 12 * 60 * 60_000;
const TICKET_MS = 15_000;
const MAX_TICKETS = 16;
const MAX_VIEWERS = 16;
const COOKIE_NAME = "openwork_desktop";

const execute = promisify(execFile);
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const quote = (value: string) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** Async scrypt verifier matching the setup script and Node's default scrypt parameters. The password itself is never stored or logged. */
export async function createDesktopPasswordFile(password: string, saltByteLength = 16): Promise<DesktopPasswordFile> {
  if (typeof password !== "string" || password.length < 8) throw new Error("Use a desktop password with at least 8 characters.");
  const salt = randomBytes(saltByteLength);
  const hash = await scryptAsync(password, salt, SCRYPT_KEYLEN);
  return { version: 1, salt: salt.toString("hex"), hash: hash.toString("hex") };
}

export async function verifyDesktopPassword(password: string, stored: unknown): Promise<boolean> {
  if (typeof password !== "string" || password.length === 0 || password.length > 512) return false;
  if (!stored || typeof stored !== "object") return false;
  const record = stored as Partial<DesktopPasswordFile>;
  if (typeof record.salt !== "string" || typeof record.hash !== "string") return false;
  if (!/^[0-9a-f]{32,}$/i.test(record.salt) || !/^[0-9a-f]{64}$/i.test(record.hash)) return false;
  try {
    const expected = Buffer.from(record.hash, "hex");
    const actual = await scryptAsync(password, Buffer.from(record.salt, "hex"), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

async function readPasswordFile(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ApiError(503, "desktop_password_unavailable", "The virtual desktop password is not configured. Run: sudo openwork-vps desktop setup");
    }
    throw new ApiError(503, "desktop_password_unavailable", "The virtual desktop password file could not be read.");
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    throw new ApiError(503, "desktop_password_unavailable", "The virtual desktop password file is invalid. Run: sudo openwork-vps desktop setup --reset-password");
  }
}

function desktopApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "desktop_unavailable";
  const message = error instanceof Error ? error.message : "Reconnect the virtual desktop.";
  const status = code === "feature_disabled" ? 403
    : ["busy", "paused", "view_changed", "frame_changed", "desktop_not_running", "too_many_viewers"].includes(code) ? 409
      : code.startsWith("invalid_") ? 400 : 503;
  return new ApiError(status, code, message);
}

function parseCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && value) cookies.set(name, value);
  }
  return cookies;
}

function secureCookieFor(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https" || request.url.startsWith("https://")
    || request.headers.get("origin")?.startsWith("https://") === true;
}

function validOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

function derivedOrigins(request: Request, configured: string[]): Set<string> {
  const origins = new Set<string>();
  const add = (value: string | undefined | null) => {
    if (!value) return;
    const origin = validOrigin(value);
    if (origin) origins.add(origin);
  };
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : new URL(request.url).protocol.replace(":", "");
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host")?.trim();
  if (forwardedHost) add(`${protocol}://${forwardedHost}`);
  add(request.url);
  const origin = request.headers.get("origin");
  if (origin) add(origin);
  add(process.env.OPENWORK_PUBLIC_URL);
  for (const entry of configured) add(entry);
  return origins;
}

export type ViewerTicket = { origin: string; control: boolean; expiresAt: number };

export interface VpsDesktopControllerOptions {
  computer: VpsDesktopComputer;
  authFile: string;
  viewPort: number;
  controlPort: number;
  connectTcp?: (port: number) => Promise<Duplex>;
  now?: () => number;
  configuredOrigins?: string[];
  hostAllowed?: (host: string | undefined) => boolean;
}

export class VpsDesktopController {
  readonly computer: VpsDesktopComputer;
  readonly authFile: string;
  readonly viewPort: number;
  readonly controlPort: number;
  private readonly connectTcp: (port: number) => Promise<Duplex>;
  private readonly now: () => number;
  private readonly configuredOrigins: string[];
  private readonly hostAllowed?: (host: string | undefined) => boolean;
  private readonly sessions = new Map<string, number>();
  private readonly tickets = new Map<string, ViewerTicket>();
  private readonly connections = new Set<{ close(): void; control: boolean }>();
  private closed = false;

  constructor(options: VpsDesktopControllerOptions) {
    this.computer = options.computer;
    this.authFile = options.authFile;
    this.viewPort = options.viewPort;
    this.controlPort = options.controlPort;
    this.now = options.now ?? Date.now;
    this.configuredOrigins = options.configuredOrigins ?? [];
    this.hostAllowed = options.hostAllowed;
    this.connectTcp = options.connectTcp ?? ((port) => new Promise<Socket>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      const fail = (error: Error) => {
        socket.removeListener("connect", ready);
        reject(error);
      };
      const ready = () => {
        socket.removeListener("error", fail);
        socket.setNoDelay(true);
        resolve(socket);
      };
      socket.once("error", fail);
      socket.once("connect", ready);
    }));
  }

  private purge() {
    const now = this.now();
    for (const [token, expiresAt] of this.sessions) if (expiresAt <= now) this.sessions.delete(token);
    for (const [token, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(token);
  }

  sessionToken(request: Request): string | null {
    const token = parseCookies(request.headers.get("cookie")).get(COOKIE_NAME);
    if (!token) return null;
    this.purge();
    return this.sessions.has(token) ? token : null;
  }

  isUnlocked(request: Request): boolean {
    return this.sessionToken(request) !== null;
  }

  async status(request: Request): Promise<{ available: true; unlocked: boolean; ready: boolean; paused: boolean; busy: boolean; sessionId: string | null }> {
    const unlocked = this.isUnlocked(request);
    if (!unlocked) return { available: true, unlocked: false, ready: false, paused: false, busy: false, sessionId: null };
    const snapshot = await this.computer.snapshot().catch(() => ({ ready: false, paused: false, busy: false, sessionId: null }));
    return { available: true, unlocked: true, ...snapshot };
  }

  async unlock(password: string, request: Request): Promise<string> {
    const stored = await readPasswordFile(this.authFile);
    if (!(await verifyDesktopPassword(password, stored))) {
      throw new ApiError(401, "invalid_desktop_password", "That password is not right.");
    }
    this.purge();
    const token = randomBytes(32).toString("base64url");
    this.sessions.set(token, this.now() + SESSION_MS);
    return this.cookieHeader(token, request);
  }

  cookieHeader(token: string, request: Request): string {
    return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}${secureCookieFor(request) ? "; Secure" : ""}`;
  }

  clearCookieHeader(request: Request): string {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookieFor(request) ? "; Secure" : ""}`;
  }

  lock(request: Request) {
    const token = parseCookies(request.headers.get("cookie")).get(COOKIE_NAME);
    if (token) this.sessions.delete(token);
    this.revokeTickets();
    this.closeViewers();
  }

  validateOrigin(request: Request, originInput: unknown): string {
    const origin = validOrigin(originInput);
    if (!origin) throw new ApiError(400, "invalid_origin", "The desktop view needs a valid origin.");
    const headerOrigin = request.headers.get("origin");
    if (headerOrigin) {
      if (headerOrigin !== origin) throw new ApiError(403, "invalid_origin", "This origin cannot open the desktop view.");
      return origin;
    }
    if (!derivedOrigins(request, this.configuredOrigins).has(origin)) {
      throw new ApiError(403, "invalid_origin", "This origin cannot open the desktop view.");
    }
    return origin;
  }

  async issueViewer(input: { origin: unknown; control: unknown }, request: Request): Promise<{ path: string; expiresAt: number; paused: boolean; control: boolean }> {
    if (!this.isUnlocked(request)) throw new ApiError(401, "desktop_locked", "Enter the virtual desktop password first.");
    const origin = this.validateOrigin(request, input.origin);
    const snapshot = await this.computer.snapshot().catch((error) => { throw desktopApiError(error); });
    if (!snapshot.ready) throw new ApiError(409, "desktop_not_running", "The virtual desktop is not running. Start it with: sudo openwork-vps desktop start");
    this.purge();
    if (this.tickets.size >= MAX_TICKETS) throw new ApiError(409, "too_many_viewers", "Close an existing desktop view before opening another.");
    const control = input.control === true && snapshot.paused === true;
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + TICKET_MS;
    this.tickets.set(token, { origin, control, expiresAt });
    return { path: `/desktop/vnc?ticket=${encodeURIComponent(token)}`, expiresAt, paused: snapshot.paused === true, control };
  }

  revokeTickets() {
    this.tickets.clear();
  }

  closeViewers() {
    for (const connection of [...this.connections]) {
      try { connection.close(); } catch { /* already closed */ }
    }
    this.connections.clear();
  }

  async interact(action: unknown, request: Request): Promise<{ ok: true; ready: boolean; paused: boolean; busy: boolean; sessionId: string | null }> {
    if (!this.isUnlocked(request)) throw new ApiError(401, "desktop_locked", "Enter the virtual desktop password first.");
    if (action !== "takeover" && action !== "resume" && action !== "stop") {
      throw new ApiError(400, "invalid_action", "Use takeover, resume or stop.");
    }
    this.revokeTickets();
    this.closeViewers();
    try {
      await this.computer.interact({ action });
      const snapshot = await this.computer.snapshot();
      return { ok: true, ...snapshot };
    } catch (error) {
      throw desktopApiError(error);
    }
  }

  async handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/desktop/vnc") {
      rejectWebSocketUpgrade(socket, 404, "Not found.");
      return;
    }
    if (this.hostAllowed && !this.hostAllowed(request.headers.host)) {
      rejectWebSocketUpgrade(socket, 403, "Host not allowed.");
      return;
    }
    if (this.closed) {
      rejectWebSocketUpgrade(socket, 503, "The desktop view is unavailable.");
      return;
    }
    const origin = request.headers.origin;
    if (typeof origin !== "string" || origin.length === 0) {
      rejectWebSocketUpgrade(socket, 403, "An Origin header is required.");
      return;
    }
    const token = url.searchParams.get("ticket") ?? "";
    this.purge();
    const ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket) {
      rejectWebSocketUpgrade(socket, 401, "The desktop view is not authorized.");
      return;
    }
    if (ticket.origin !== origin) {
      rejectWebSocketUpgrade(socket, 403, "This origin cannot open the desktop view.");
      return;
    }
    if (this.connections.size >= MAX_VIEWERS) {
      rejectWebSocketUpgrade(socket, 503, "Too many desktop views are open.");
      return;
    }
    let snapshot: VpsDesktopStatus;
    try {
      snapshot = await this.computer.snapshot();
    } catch {
      rejectWebSocketUpgrade(socket, 503, "The virtual desktop is unavailable.");
      return;
    }
    if (!snapshot.ready) {
      rejectWebSocketUpgrade(socket, 503, "The virtual desktop is not running.");
      return;
    }
    if (ticket.control && !snapshot.paused) {
      rejectWebSocketUpgrade(socket, 409, "Take over before controlling the desktop.");
      return;
    }
    let tcp: Duplex;
    try {
      tcp = await this.connectTcp(ticket.control ? this.controlPort : this.viewPort);
    } catch {
      rejectWebSocketUpgrade(socket, 502, "The desktop viewer could not connect.");
      return;
    }
    const ws: WebSocketConnection | null = acceptWebSocket(request, socket, head, { maxPayload: 4 * 1024 * 1024 });
    if (!ws) {
      tcp.destroy();
      return;
    }
    let closed = false;
    const entry = {
      control: ticket.control,
      close: () => {
        if (closed) return;
        closed = true;
        this.connections.delete(entry);
        ws.close(1000, "Desktop view closed");
        tcp.destroy();
      },
    };
    this.connections.add(entry);
    tcp.on("data", (chunk: Buffer) => ws.sendBinary(chunk));
    tcp.once("end", () => entry.close());
    tcp.once("close", () => { if (!closed) { closed = true; this.connections.delete(entry); ws.close(1000, "Desktop closed"); } });
    tcp.once("error", () => entry.close());
    ws.onMessage((data, binary) => {
      if (!binary || closed) return;
      tcp.write(data);
    });
    ws.onClose(() => {
      if (closed) return;
      closed = true;
      this.connections.delete(entry);
      tcp.destroy();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.revokeTickets();
    this.closeViewers();
    this.sessions.clear();
    await this.computer.close().catch(() => undefined);
  }
}

export interface RegisterVpsDesktopRoutesOptions {
  routes: Route[];
  config: ServerConfig;
  desktop?: VpsDesktopController;
  jsonResponse: (data: unknown, status?: number) => Response;
  readJsonBody: (request: Request) => Promise<Record<string, unknown>>;
  requireClientScope: (ctx: RequestContext, required: TokenScope) => void;
  ensureWritable: (config: ServerConfig) => void;
}

const noStore = (response: Response) => {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
};

function requireJson(request: Request): void {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new ApiError(415, "invalid_content_type", "A JSON request is required");
  }
}

export function registerVpsDesktopRoutes(options: RegisterVpsDesktopRoutesOptions): void {
  const { routes, config, desktop, jsonResponse, readJsonBody, requireClientScope, ensureWritable } = options;
  const available = () => {
    if (!desktop) throw new ApiError(404, "desktop_unavailable", "The virtual desktop is not set up on this server. Run: sudo openwork-vps desktop setup");
    return desktop;
  };
  addRoute(routes, "GET", "/desktop/status", "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    return noStore(jsonResponse(await available().status(ctx.request)));
  });
  addRoute(routes, "POST", "/desktop/unlock", "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    requireJson(ctx.request);
    const body = await readJsonBody(ctx.request);
    if (Object.keys(body).some((key) => key !== "password") || typeof body.password !== "string" || body.password.length === 0 || body.password.length > 512) {
      throw new ApiError(400, "invalid_password", "Enter the desktop password.");
    }
    const cookie = await available().unlock(body.password, ctx.request);
    const response = jsonResponse({ ok: true, unlocked: true });
    response.headers.set("Set-Cookie", cookie);
    return noStore(response);
  });
  addRoute(routes, "POST", "/desktop/lock", "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    requireJson(ctx.request);
    const desktopController = available();
    desktopController.lock(ctx.request);
    const response = jsonResponse({ ok: true, unlocked: false });
    response.headers.set("Set-Cookie", desktopController.clearCookieHeader(ctx.request));
    return noStore(response);
  });
  addRoute(routes, "POST", "/desktop/viewer", "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    requireJson(ctx.request);
    const body = await readJsonBody(ctx.request);
    if (Object.keys(body).some((key) => key !== "origin" && key !== "control")) {
      throw new ApiError(400, "invalid_viewer_request", "Only origin and control are accepted.");
    }
    const ticket = await available().issueViewer({ origin: body.origin, control: body.control === true }, ctx.request);
    return noStore(jsonResponse(ticket));
  });
  addRoute(routes, "POST", "/desktop/interact", "client", async (ctx) => {
    requireClientScope(ctx, "collaborator");
    ensureWritable(config);
    requireJson(ctx.request);
    const body = await readJsonBody(ctx.request);
    if (Object.keys(body).some((key) => key !== "action")) {
      throw new ApiError(400, "invalid_action", "Only action is accepted.");
    }
    return noStore(jsonResponse(await available().interact(body.action, ctx.request)));
  });
}

export interface VpsDesktopBridge {
  enabled: boolean;
  desktop?: VpsDesktopController;
  handleUpgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
  close: () => Promise<void>;
}

function desktopMachine(xauthority: string | undefined) {
  const authPrefix = xauthority?.trim() ? `export XAUTHORITY=${quote(xauthority.trim())}; ` : "";
  return {
    async run(command: string, timeout: number) {
      try {
        const result = await execute("/bin/sh", ["-c", `${authPrefix}${command}`], { timeout, maxBuffer: 1024 * 1024 });
        return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        const failure = error as Error & { code?: number | string; killed?: boolean; stdout?: unknown; stderr?: unknown };
        if (failure.killed) throw error;
        return {
          exitCode: typeof failure.code === "number" ? failure.code : 1,
          stdout: String(failure.stdout ?? ""),
          stderr: String(failure.stderr ?? failure.message),
        };
      }
    },
    read: (path: string) => readFile(path),
  };
}

export async function startVpsDesktopBridge(
  config: ServerConfig,
  options: { createComputer?: (input: { directory: string; display: string; machine: ReturnType<typeof desktopMachine> }) => Promise<VpsDesktopComputer> } = {},
): Promise<VpsDesktopBridge> {
  const disabled = async (request: IncomingMessage, socket: Duplex) => {
    rejectWebSocketUpgrade(socket, 404, "The virtual desktop is not set up on this server.");
    void request;
  };
  if (process.env.OPENWORK_DESKTOP !== "1") {
    return { enabled: false, handleUpgrade: disabled, close: async () => {} };
  }
  const display = process.env.OPENWORK_DESKTOP_DISPLAY?.trim() || ":99";
  const directory = process.env.OPENWORK_DESKTOP_STATE_DIR?.trim() || join(runtimeStorageDir(config), "vps-desktop");
  const authFile = process.env.OPENWORK_DESKTOP_AUTH_FILE?.trim() || "/etc/openwork/desktop-auth.json";
  const viewPort = Number(process.env.OPENWORK_DESKTOP_VNC_PORT || "5900");
  const controlPort = Number(process.env.OPENWORK_DESKTOP_VNC_CONTROL_PORT || "5901");
  if (!Number.isInteger(viewPort) || viewPort < 1 || viewPort > 65535 || !Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535 || viewPort === controlPort) {
    throw new Error("OPENWORK_DESKTOP_VNC_PORT and OPENWORK_DESKTOP_VNC_CONTROL_PORT must be distinct valid ports.");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const machine = desktopMachine(process.env.OPENWORK_DESKTOP_XAUTHORITY);
  const computer = options.createComputer
    ? await options.createComputer({ directory, display, machine })
    : await createCloudComputer({ directory, display, machine, enabled: async () => true, onActivity: touchCloudComputerActivity });
  const desktop = new VpsDesktopController({
    computer,
    authFile,
    viewPort,
    controlPort,
    configuredOrigins: process.env.OPENWORK_PUBLIC_URL ? [process.env.OPENWORK_PUBLIC_URL] : [],
    hostAllowed: (host) => {
      if (!config.allowedHosts || config.allowedHosts.length === 0 || config.allowedHosts.includes("*")) return true;
      if (!host) return false;
      const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
      return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1"
        || hostname === config.host || config.allowedHosts.some((entry) => entry === hostname);
    },
  });
  const bridgeToken = randomBytes(32).toString("base64url");
  const bridge = await serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.headers.get("authorization") !== `Bearer ${bridgeToken}`) return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      if (request.method !== "POST" || !["/computer/task", "/computer/program", "/browser/task"].includes(path)) return new Response(null, { status: 404 });
      try {
        const text = await request.text();
        if (text.length > 64_000) return new Response(null, { status: 413 });
        const body: unknown = JSON.parse(text);
        if (!body || typeof body !== "object" || Array.isArray(body)) return new Response(null, { status: 400 });
        return Response.json(await computer.task(path, Object.fromEntries(Object.entries(body)), request.signal));
      } catch (error) {
        const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "computer_interrupted";
        return Response.json({ ok: false, code, retrySafe: false, error: error instanceof Error ? error.message : "Computer operation did not finish. Observe before retrying." });
      }
    },
  });
  const discovery = process.env.OPENWORK_DESKTOP_BRIDGE_FILE?.trim() || join(directory, "ui-control.json");
  const previousDiscovery = process.env.OPENWORK_UI_CONTROL_DISCOVERY;
  try {
    await mkdir(dirname(discovery), { recursive: true, mode: 0o700 });
    await writeFile(discovery, JSON.stringify({ baseUrl: `http://127.0.0.1:${bridge.port}`, token: bridgeToken }), { mode: 0o600 });
    process.env.OPENWORK_UI_CONTROL_DISCOVERY = discovery;
  } catch (error) {
    await bridge.stop();
    await computer.close().catch(() => undefined);
    throw error;
  }
  return {
    enabled: true,
    desktop,
    handleUpgrade: (request, socket, head) => desktop.handleUpgrade(request, socket, head),
    close: async () => {
      await desktop.close();
      await bridge.stop();
      await rm(discovery, { force: true }).catch(() => undefined);
      if (previousDiscovery === undefined) delete process.env.OPENWORK_UI_CONTROL_DISCOVERY;
      else process.env.OPENWORK_UI_CONTROL_DISCOVERY = previousDiscovery;
    },
  };
}
