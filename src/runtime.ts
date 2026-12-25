import type { HostCapabilities, OAuthAppConfig, SecretStore } from "./types";
import type { DockerAdapter } from "./docker/types";
import type { PluginSettings } from "./config";

export type Transport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Logger {
  debug?(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface EndpointSet {
  auth: string;
  token: string;
  userInfo: string;
  control: string;
  inference: string;
}

export interface LoopbackServer {
  port: number;
  close(): Promise<void>;
}

export interface LoopbackBinder {
  bind(handler: (req: unknown, res: unknown) => void): Promise<LoopbackServer>;
}

export interface RuntimeDeps {
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  transport?: Transport;
  secretStore?: SecretStore;
  oauthApp?: OAuthAppConfig | null;
  oauthTimeoutMs?: number;
  endpoints?: Partial<EndpointSet>;
  settings?: PluginSettings;
  loopback?: LoopbackBinder;
  randomBytes?: (size: number) => Uint8Array;
  logger?: Logger;
  host?: Partial<HostCapabilities>;
  docker?: DockerAdapter;
}

export interface ResolvedRuntime {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  transport: Transport;
  secretStore?: SecretStore;
  oauthApp: OAuthAppConfig | null;
  oauthTimeoutMs: number;
  endpoints: EndpointSet;
  settings: PluginSettings;
  loopback?: LoopbackBinder;
  randomBytes: (size: number) => Uint8Array;
  logger: Logger;
  host?: Partial<HostCapabilities>;
  docker?: DockerAdapter;
}

export function resolveRuntime(_overrides: RuntimeDeps = {}): ResolvedRuntime {
  throw new Error("NOT_IMPLEMENTED: resolveRuntime");
}
