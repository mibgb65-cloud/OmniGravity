import { OmniGravityPlugin } from "../../src/index";
import type { MagpiePluginInput } from "../../src/index";
import { PROVIDER_ID } from "../../src/config";
import type { AuthRecord, PluginHooks, ProviderConfig } from "../../src/types";

// A host shaped like yetone/magpie v0.1.7582 internal/plugin/host.js
// loadPlugins(): no input.runtime, no magpie.hostCapabilities, magpie.options
// only returns declared boolean provider options, auth.set replaces the
// record at keyFor(id), and auth.get is the host's {data:undefined} stub.
export interface RealShapeHostOptions {
  packageOptions?: unknown;
  providerOptions?: Record<string, boolean>;
  authRecords?: Record<string, AuthRecord>;
  authWriteRefused?: boolean;
}

export interface RealShapeHost {
  input: MagpiePluginInput;
  authFile: Map<string, AuthRecord>;
  authSetCalls: Array<{ pathId: string; key: string; body: Record<string, unknown> }>;
  authGetCalls: Array<{ pathId: string }>;
  config: ProviderConfig;
  configError?: unknown;
  plugin: PluginHooks;
  declaredOptions(): Record<string, boolean>;
  setActiveKey(key?: string): void;
}

export async function createRealShapeHost(options: RealShapeHostOptions = {}): Promise<RealShapeHost> {
  const authFile = new Map<string, AuthRecord>(
    Object.entries(options.authRecords ?? {}).map(([key, value]) => [key, structuredClone(value)]),
  );
  const authSetCalls: Array<{ pathId: string; key: string; body: Record<string, unknown> }> = [];
  const authGetCalls: Array<{ pathId: string }> = [];
  let activeKey: string | undefined;
  let plugin: PluginHooks | undefined;
  const keyFor = (id: string): string => (activeKey && id === PROVIDER_ID ? activeKey : id);
  const declaredOptions = (): Record<string, boolean> => {
    const declared = Array.isArray(plugin?.auth?.options)
      ? (plugin!.auth!.options as Array<{ key?: unknown; default?: unknown }>)
      : [];
    const out: Record<string, boolean> = {};
    for (const option of declared) {
      if (!option || typeof option.key !== "string" || option.key.length === 0) continue;
      out[option.key] =
        typeof options.providerOptions?.[option.key] === "boolean"
          ? options.providerOptions[option.key]!
          : option.default === true;
    }
    return out;
  };
  const client = {
    auth: {
      set: async (input: { path?: { id?: string }; body?: Record<string, unknown> }) => {
        if (options.authWriteRefused) throw new Error("auth store write refused");
        const id = input?.path?.id;
        const body = input?.body;
        if (typeof id === "string" && body && typeof body === "object") {
          const key = keyFor(id);
          authSetCalls.push({ pathId: id, key, body: structuredClone(body) });
          authFile.set(key, structuredClone(body) as AuthRecord);
        }
        return { data: true };
      },
      get: async (input?: { path?: { id?: string } }) => {
        authGetCalls.push({ pathId: input?.path?.id ?? "" });
        return { data: undefined };
      },
      lock: async (input: { path?: { id?: string } }, fn: (stored: unknown) => unknown) => {
        const id = input?.path?.id;
        const key = typeof id === "string" ? keyFor(id) : "";
        return fn(key ? authFile.get(key) : undefined);
      },
    },
  };
  const directory = "/config/magpie";
  const input: MagpiePluginInput = {
    client,
    project: { id: "magpie", worktree: directory, vcs: undefined, time: { created: Date.now() } },
    directory,
    worktree: directory,
    experimental_workspace: { register() {} },
    serverUrl: new URL("http://127.0.0.1:4096"),
    $: {},
    magpie: {
      option: (_provider: string, key: string) => declaredOptions()[key] ?? false,
      options: (_provider: string) => declaredOptions(),
      load: () => true,
      tag: () => true,
      usage: () => true,
      account: () => PROVIDER_ID,
      cardActions: true,
      askedOnlySearches: true,
      chatSearches: true,
      searchCards: true,
      checkinActionRequired: true,
    },
  };
  plugin = await OmniGravityPlugin(input, options.packageOptions ?? {});
  const config: ProviderConfig = { provider: {} };
  let configError: unknown;
  try {
    await plugin.config?.(config);
  } catch (error) {
    configError = error;
  }
  return {
    input,
    authFile,
    authSetCalls,
    authGetCalls,
    config,
    configError,
    plugin,
    declaredOptions,
    setActiveKey(key?: string) {
      activeKey = key;
    },
  };
}
