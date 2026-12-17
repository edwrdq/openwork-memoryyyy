import { readEffectiveRuntimeOpencodeConfig, runtimeProviderMap } from "../runtime-opencode-config-store.js";
import { readLocalProviderAuth, readUserConfigProviders } from "../opencode-v2-local-auth.js";
import { resolveProviderConfigTemplates } from "../provider-config-templates.js";
import { externalFetch } from "../server-fetch.js";
import { isRecord } from "../workspace-kv-store.js";
import type { EnvService } from "../env-file.js";
import type { ServerConfig } from "../types.js";
import type { MemoryCompletion, MemoryCompletionInput } from "./extraction.js";

export type MemoryCompletionTarget = {
  providerId: string;
  modelId: string;
  npm: string;
  baseUrl: string;
  credential: string;
  headers: Record<string, string>;
};

const PREFERRED_PROVIDERS = ["openwork", "openwork-free"];
const KNOWN_PROVIDER_DEFAULTS: Record<string, { baseUrl?: string; npm?: string }> = {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", npm: "@openrouter/ai-sdk-provider" },
  openai: { baseUrl: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
  anthropic: { baseUrl: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
  google: { baseUrl: "https://generativelanguage.googleapis.com", npm: "@ai-sdk/google" },
};

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function providerBaseUrl(provider: Record<string, unknown>, providerId = ""): string {
  const options = isRecord(provider.options) ? provider.options : {};
  const base = trimmedString(options.baseURL) || trimmedString(provider.api) || KNOWN_PROVIDER_DEFAULTS[providerId]?.baseUrl || "";
  if (!base) return "";
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (url.username || url.password) return "";
    return base.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function providerEnvNames(provider: Record<string, unknown>): string[] {
  return Array.isArray(provider.env) ? provider.env.filter((name): name is string => typeof name === "string" && name.trim().length > 0) : [];
}

function providerModelIds(provider: Record<string, unknown>): string[] {
  if (!isRecord(provider.models)) return [];
  return Object.keys(provider.models).filter((id) => id.trim().length > 0);
}

async function readCredentialValues(env?: EnvService): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && value.trim()) values.set(key, value.trim());
  }
  if (env) {
    for (const record of await env.list().catch(() => [])) {
      if (record.value.trim()) values.set(record.key, record.value.trim());
    }
  }
  return values;
}

function providerCredential(provider: Record<string, unknown>, envValues: Map<string, string>): string {
  const options = isRecord(provider.options) ? provider.options : {};
  const explicit = trimmedString(options.apiKey);
  if (explicit && !explicit.includes("{env:")) return explicit;
  for (const name of providerEnvNames(provider)) {
    const value = envValues.get(name);
    if (value) return value;
  }
  return "";
}

function providerHeaders(provider: Record<string, unknown>): Record<string, string> {
  const options = isRecord(provider.options) ? provider.options : {};
  if (!isRecord(options.headers)) return {};
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.headers)) {
    if (typeof value === "string") headers[key] = value;
  }
  return headers;
}

export function resolveMemoryCompletionTarget(input: {
  providers: Record<string, Record<string, unknown>>;
  envValues: Map<string, string>;
  providerKeys?: ReadonlyMap<string, string>;
  model?: { providerId: string; modelId: string };
}): MemoryCompletionTarget | null {
  const build = (providerId: string, modelId: string): MemoryCompletionTarget | null => {
    const provider = input.providers[providerId];
    if (!provider) return null;
    const baseUrl = providerBaseUrl(provider, providerId);
    const credential = providerCredential(provider, input.envValues) || input.providerKeys?.get(providerId)?.trim() || "";
    if (!baseUrl || !credential) return null;
    const modelEntry = isRecord(provider.models) ? provider.models[modelId] : undefined;
    const requestModelId = isRecord(modelEntry) && typeof modelEntry.id === "string" && modelEntry.id.trim()
      ? modelEntry.id.trim() : modelId;
    return {
      providerId,
      modelId: requestModelId,
      npm: trimmedString(provider.npm) || KNOWN_PROVIDER_DEFAULTS[providerId]?.npm || "",
      baseUrl,
      credential,
      headers: providerHeaders(provider),
    };
  };
  if (input.model) {
    const providerId = input.model.providerId.trim();
    const modelId = input.model.modelId.trim();
    if (!providerId || !modelId) return null;
    return build(providerId, modelId);
  }
  const ordered = [
    ...PREFERRED_PROVIDERS,
    ...Object.keys(input.providers).filter((id) => !PREFERRED_PROVIDERS.includes(id)).sort(),
  ];
  for (const providerId of ordered) {
    const provider = input.providers[providerId];
    if (!provider) continue;
    const modelId = providerModelIds(provider)[0];
    if (!modelId) continue;
    const target = build(providerId, modelId);
    if (target) return target;
  }
  return null;
}

function endpointWithPath(baseUrl: string, suffix: string): string {
  if (baseUrl.endsWith(suffix)) return baseUrl;
  if (suffix.startsWith("/v1/") && /\/v1$/.test(baseUrl)) {
    return `${baseUrl}${suffix.slice(3)}`;
  }
  try {
    const url = new URL(baseUrl);
    if (suffix.startsWith("/v1/") && (url.pathname === "/" || url.pathname === "")) {
      return `${baseUrl}${suffix}`;
    }
  } catch {
  }
  return `${baseUrl}${suffix}`;
}

export function buildMemoryProviderRequest(target: MemoryCompletionTarget, input: Pick<MemoryCompletionInput, "system" | "prompt">): { url: string; init: RequestInit } {
  const npm = target.npm.toLowerCase();
  if (npm.includes("anthropic")) {
    return {
      url: endpointWithPath(target.baseUrl, "/v1/messages"),
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": target.credential,
          "anthropic-version": "2023-06-01",
          ...target.headers,
        },
        body: JSON.stringify({
          model: target.modelId,
          max_tokens: 400,
          system: input.system,
          messages: [{ role: "user", content: input.prompt }],
        }),
      },
    };
  }
  if (npm.includes("google") && !npm.includes("anthropic")) {
    return {
      url: `${target.baseUrl}/models/${encodeURIComponent(target.modelId)}:generateContent`,
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": target.credential,
          ...target.headers,
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: input.system }] },
          contents: [{ role: "user", parts: [{ text: input.prompt }] }],
          generation_config: { max_output_tokens: 400, temperature: 0 },
        }),
      },
    };
  }
  const url = target.baseUrl.endsWith("/chat/completions")
    ? target.baseUrl
    : endpointWithPath(target.baseUrl, "/v1/chat/completions");
  return {
    url,
    init: {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${target.credential}`,
        ...target.headers,
      },
      body: JSON.stringify({
        model: target.modelId,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.prompt },
        ],
        max_tokens: 400,
        temperature: 0,
      }),
    },
  };
}

function textFromContentParts(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

export function parseMemoryProviderResponse(payload: unknown): string {
  if (!isRecord(payload)) return "";
  if (Array.isArray(payload.content)) {
    return textFromContentParts(payload.content).trim();
  }
  if (Array.isArray(payload.candidates)) {
    const candidate = payload.candidates.find(isRecord);
    const content = candidate && isRecord(candidate.content) ? candidate.content : undefined;
    return textFromContentParts(content?.parts).trim();
  }
  if (Array.isArray(payload.choices)) {
    const choice = payload.choices.find(isRecord);
    const message = choice && isRecord(choice.message) ? choice.message : undefined;
    return textFromContentParts(message?.content).trim();
  }
  return "";
}

export function createRuntimeMemoryCompletion(options: {
  config: ServerConfig;
  workspaceId: string;
  env?: EnvService;
  fetchImpl?: typeof fetch;
  providerCatalog?: () => Promise<Record<string, Record<string, unknown>> | null>;
}): MemoryCompletion {
  const fetchImpl = options.fetchImpl ?? externalFetch;
  return async (input: MemoryCompletionInput): Promise<string> => {
    const [runtime, envValues, localAuth, userFile, catalogProviders] = await Promise.all([
      readEffectiveRuntimeOpencodeConfig(options.config, options.workspaceId),
      readCredentialValues(options.env),
      readLocalProviderAuth().catch(() => ({ apiKeys: new Map<string, string>(), signIns: new Set<string>() })),
      readUserConfigProviders().catch(() => ({ directory: "", providers: {} })),
      options.providerCatalog ? options.providerCatalog().catch(() => null) : Promise.resolve(null),
    ]);
    const runtimeProviders = runtimeProviderMap(runtime);
    const userTemplate = await resolveProviderConfigTemplates(
      Object.fromEntries(Object.entries(userFile.providers).filter(([id]) => !(id in runtimeProviders))),
      {
        directory: userFile.directory,
        environment: envValues,
        localProviderIds: new Set(Object.keys(userFile.providers)),
        remoteEnvironmentNames: new Map(),
        inheritedEnvironment: process.env,
        ...(process.env.HOME ? { home: process.env.HOME } : {}),
      },
    ).catch(() => ({ providers: {} as Record<string, unknown> }));
    const providers: Record<string, Record<string, unknown>> = {
      ...Object.fromEntries(Object.entries(userTemplate.providers).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))),
      ...runtimeProviders,
      ...(catalogProviders ?? {}),
    };
    const target = resolveMemoryCompletionTarget({
      providers,
      envValues,
      providerKeys: localAuth.apiKeys,
      model: input.model,
    });
    if (!target) {
      throw new Error(input.model
        ? `No model provider is available for memory extraction for ${input.model.providerId}/${input.model.modelId}. Nothing was sent to another provider.`
        : "No model provider is available for memory extraction.");
    }
    const request = buildMemoryProviderRequest(target, input);
    const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
    const response = await fetchImpl(request.url, { ...request.init, signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Memory extraction model request failed with status ${response.status}.`);
    }
    const payload: unknown = await response.json().catch(() => null);
    const text = parseMemoryProviderResponse(payload);
    if (!text) throw new Error("Memory extraction model returned no text.");
    return text;
  };
}
