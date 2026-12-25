import { PROVIDER_ID } from "./config";
import type { PluginHooks } from "./types";
import type { RuntimeDeps } from "./runtime";

export interface MagpieClient {
  auth?: {
    set?: (input: { path: { id: string }; body: Record<string, unknown> }) => Promise<unknown>;
    get?: (input: { path: { id: string } }) => Promise<unknown>;
  };
  [key: string]: unknown;
}

export interface MagpiePluginInput {
  client?: MagpieClient;
  magpie?: Record<string, unknown>;
  runtime?: RuntimeDeps;
  [key: string]: unknown;
}

export const OmniGravityPlugin = async (_input: MagpiePluginInput = {}, _options?: unknown): Promise<PluginHooks> => ({
  // Stub: the provider is not registered yet (H01 fails on the missing entry).
  config: async () => {},
  auth: {
    provider: PROVIDER_ID,
    methods: [
      {
        type: "oauth",
        label: "Google",
        authorize: async () => {
          throw new Error("NOT_IMPLEMENTED: oauth authorize");
        },
      },
    ],
    refresh: async () => {
      throw new Error("NOT_IMPLEMENTED: auth refresh");
    },
    usage: async () => {
      throw new Error("NOT_IMPLEMENTED: auth usage");
    },
    loader: async () => {
      throw new Error("NOT_IMPLEMENTED: auth loader");
    },
  },
  provider: {
    id: PROVIDER_ID,
    models: async () => {
      throw new Error("NOT_IMPLEMENTED: provider models");
    },
  },
});

export default OmniGravityPlugin;
