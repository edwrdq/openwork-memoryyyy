/** @jsxImportSource react */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Root } from "react-dom/client";

let createRoot: typeof import("react-dom/client")["createRoot"];
let MemoryView: typeof import("../src/react-app/domains/settings/pages/memory-view")["MemoryView"];
let getWorkspaceSettingsTabs: typeof import("../src/react-app/domains/settings/shell/settings-page")["getWorkspaceSettingsTabs"];
let getSettingsTabLabel: typeof import("../src/react-app/domains/settings/shell/settings-page")["getSettingsTabLabel"];
const ownedDom = !GlobalRegistrator.isRegistered && typeof document === "undefined";
let root: Root | null = null;

beforeAll(async () => {
  if (ownedDom) GlobalRegistrator.register({ url: "http://localhost/" });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  createRoot = (await import("react-dom/client")).createRoot;
  ({ MemoryView } = await import("../src/react-app/domains/settings/pages/memory-view"));
  ({ getWorkspaceSettingsTabs, getSettingsTabLabel } = await import("../src/react-app/domains/settings/shell/settings-page"));
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});
afterAll(async () => {
  if (ownedDom) await GlobalRegistrator.unregister();
});

type Topic = {
  slug: string;
  title: string;
  type: "user" | "feedback" | "project" | "reference";
  summary: string;
  sensitive: boolean;
  createdAt: string;
  updatedAt: string;
  path: string;
};

const deployTopic: Topic = {
  slug: "deploy-notes",
  title: "Deployment notes",
  type: "project",
  summary: "Production deploys happen on Fridays",
  sensitive: false,
  createdAt: "2026-12-16T10:00:00.000Z",
  updatedAt: "2026-12-16T10:00:00.000Z",
  path: "topics/deploy-notes.md",
};

const healthTopic: Topic = {
  slug: "health",
  title: "Health notes",
  type: "user",
  summary: "Takes medication daily",
  sensitive: true,
  createdAt: "2026-12-16T10:00:00.000Z",
  updatedAt: "2026-12-16T10:00:00.000Z",
  path: "topics/health.md",
};

type StubClient = {
  listMemory: (workspaceId: string) => Promise<{ topics: Topic[]; settings: { includeSensitive: boolean }; index: { content: string; lineCount: number; byteLength: number; maxLines: number; maxBytes: number; truncated: boolean; overCap: boolean; overLines: boolean; overBytes: boolean } }>;
  readMemoryTopic: (workspaceId: string, topic: string) => Promise<{ topic: Topic; body: string }>;
  writeMemoryTopic: (workspaceId: string, topic: string, input: { title?: string; type?: string; summary?: string; body?: string; note?: string }) => Promise<{ ok: true; topic: Topic; body: string; created: boolean; changed: boolean; consolidated: boolean; indexOverCap: boolean; indexOverLines: boolean; indexOverBytes: boolean; hint: string | null }>;
  deleteMemoryTopic: (workspaceId: string, topic: string) => Promise<{ ok: true; deleted: boolean; indexOverCap: boolean; indexOverLines: boolean; indexOverBytes: boolean }>;
  updateMemorySettings: (workspaceId: string, includeSensitive: boolean) => Promise<{ settings: { includeSensitive: boolean } }>;
};

function createClient(topics: Topic[], bodies: Record<string, string>): { client: StubClient; writes: Array<{ topic: string; input: Record<string, unknown> }>; deletes: string[]; settings: boolean[] } {
  const writes: Array<{ topic: string; input: Record<string, unknown> }> = [];
  const deletes: string[] = [];
  const settings: boolean[] = [];
  const client: StubClient = {
    listMemory: async () => ({
      topics,
      settings: { includeSensitive: false },
      index: { content: "", lineCount: topics.length, byteLength: 1, maxLines: 200, maxBytes: 25_600, truncated: false, overCap: false, overLines: false, overBytes: false },
    }),
    readMemoryTopic: async (_workspaceId, topic) => {
      const found = topics.find((entry) => entry.slug === topic) ?? deployTopic;
      return { topic: found, body: bodies[topic] ?? "" };
    },
    writeMemoryTopic: async (_workspaceId, topic, input) => {
      writes.push({ topic, input });
      return { ok: true, topic: { ...deployTopic, slug: topic, ...(typeof input.title === "string" ? { title: input.title } : {}) }, body: input.body ?? "", created: false, changed: true, consolidated: false, indexOverCap: false, indexOverLines: false, indexOverBytes: false, hint: null };
    },
    deleteMemoryTopic: async (_workspaceId, topic) => {
      deletes.push(topic);
      return { ok: true, deleted: true, indexOverCap: false, indexOverLines: false, indexOverBytes: false };
    },
    updateMemorySettings: async (_workspaceId, includeSensitive) => {
      settings.push(includeSensitive);
      return { settings: { includeSensitive } };
    },
  };
  return { client, writes, deletes, settings };
}

async function render(client: StubClient | null) {
  const element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root?.render(
    <QueryClientProvider client={queryClient}>
      <MemoryView client={client as never} workspaceId="ws_test" />
    </QueryClientProvider>,
  ));
  return element;
}

function buttonByText(element: Element | Document, text: string): HTMLButtonElement | null {
  return [...element.querySelectorAll("button")].find((button) => button.textContent?.trim() === text) ?? null;
}

async function waitFor(assertion: () => void, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - start > timeoutMs) throw error;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

test("memory is a workspace settings tab with its own label", () => {
  expect(getWorkspaceSettingsTabs()).toContain("memory");
  expect(getSettingsTabLabel("memory")).toBe("Memory");
});

test("topics render with their type, sensitive marker and requested inclusion switch", async () => {
  const { client, settings } = createClient([deployTopic, healthTopic], {});
  const element = await render(client);
  await waitFor(() => expect(element.textContent).toContain("Deployment notes"));
  expect(element.textContent).toContain("Deployment notes");
  expect(element.textContent).toContain("Production deploys happen on Fridays");
  expect(element.textContent).toContain("Project");
  expect(element.textContent).toContain("Health notes");
  expect(element.textContent).toContain("User");
  expect(element.querySelector('[aria-label="Sensitive memory"]')).not.toBeNull();
  const switchControl = element.querySelector<HTMLElement>("[role='switch']");
  expect(switchControl).not.toBeNull();
  await act(async () => switchControl?.click());
  expect(settings).toEqual([true]);
});

test("an empty memory store invites the first topic", async () => {
  const { client } = createClient([], {});
  const element = await render(client);
  await waitFor(() => expect(element.textContent).toContain("No memory topics yet."));
  expect(buttonByText(element, "New topic")).not.toBeNull();
});

test("editing a topic saves the edited body through the client", async () => {
  const { client, writes } = createClient([deployTopic], { "deploy-notes": "- Production deploys happen on Fridays" });
  const element = await render(client);
  await waitFor(() => expect(buttonByText(element, "Edit")).not.toBeNull());
  await act(async () => buttonByText(element, "Edit")?.click());
  await waitFor(() => expect([...element.querySelectorAll("textarea")].some((area) => area.value.includes("deploys happen on Fridays"))).toBe(true));
  const body = [...element.querySelectorAll("textarea")].find((area) => area.value.includes("deploys happen on Fridays"));
  await act(async () => {
    if (body) setNativeValue(body, "- Production deploys happen on Fridays after code review");
  });
  await act(async () => buttonByText(element, "Save topic")?.click());
  await waitFor(() => expect(writes.length).toBe(1));
  expect(writes[0]?.topic).toBe("deploy-notes");
  expect(writes[0]?.input.body).toBe("- Production deploys happen on Fridays after code review");
  expect(writes[0]?.input.type).toBe("project");
});

test("deleting asks for confirmation before removing the topic", async () => {
  const { client, deletes } = createClient([deployTopic], {});
  const element = await render(client);
  await waitFor(() => expect(buttonByText(element, "Delete")).not.toBeNull());
  await act(async () => buttonByText(element, "Delete")?.click());
  await waitFor(() => expect(document.body.textContent).toContain("Delete this memory topic?"));
  await act(async () => buttonByText(document.body, "Delete topic")?.click());
  await waitFor(() => expect(deletes).toEqual(["deploy-notes"]));
});

test("without a server client the view reports memory as unavailable", async () => {
  const element = await render(null);
  expect(element.textContent).toContain("Memory is not available for this workspace.");
});
