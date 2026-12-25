import type { CredentialEnvelope } from "./auth/envelope";
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { FIXED_ENDPOINTS, normalizePluginSettings } from "./config";
import type { PluginSettings } from "./config";
import type { HostCapabilities, OAuthAppConfig, SecretStore } from "./types";
import type { DockerAdapter } from "./docker/types";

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
  secretStore?: SecretStore | CredentialEnvelope;
  oauthApp?: OAuthAppConfig | null;
  oauthTimeoutMs?: number;
  endpoints?: Partial<EndpointSet>;
  settings?: PluginSettings;
  loopback?: LoopbackBinder;
  randomBytes?: (size: number) => Uint8Array;
  logger?: Logger;
  host?: HostCapabilities;
  docker?: DockerAdapter;
  antigravityCompat?: boolean;
}

export interface ResolvedRuntime {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  transport: Transport;
  secretStore?: SecretStore | CredentialEnvelope;
  oauthApp: OAuthAppConfig | null;
  oauthTimeoutMs: number;
  endpoints: EndpointSet;
  settings: PluginSettings;
  loopback?: LoopbackBinder;
  randomBytes: (size: number) => Uint8Array;
  logger: Logger;
  host?: HostCapabilities;
  docker?: DockerAdapter;
  antigravityCompat: boolean;
}

const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function trustedEndpoint(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid fixed endpoint ${name}`);
  }
  if (parsed.protocol !== "https:") throw new Error(`endpoint ${name} must be https`);
  return value.replace(/\/+$/, "");
}

export function resolveRuntime(overrides: RuntimeDeps = {}): ResolvedRuntime {
  const endpoints: EndpointSet = {
    auth: trustedEndpoint(overrides.endpoints?.auth ?? FIXED_ENDPOINTS.auth, "auth"),
    token: trustedEndpoint(overrides.endpoints?.token ?? FIXED_ENDPOINTS.token, "token"),
    userInfo: trustedEndpoint(overrides.endpoints?.userInfo ?? FIXED_ENDPOINTS.userInfo, "userInfo"),
    control: trustedEndpoint(overrides.endpoints?.control ?? FIXED_ENDPOINTS.control, "control"),
    inference: trustedEndpoint(overrides.endpoints?.inference ?? FIXED_ENDPOINTS.inference, "inference"),
  };
  const settings = normalizePluginSettings(overrides.settings ?? {});
  const oauthTimeoutMs =
    overrides.oauthTimeoutMs ??
    settings.oauthTimeoutMs ??
    5 * 60 * 1000;
  return {
    now: overrides.now ?? (() => Date.now()),
    sleep: overrides.sleep ?? abortableSleep,
    transport: overrides.transport ?? ((input, init) => fetch(input as RequestInfo, init)),
    secretStore: overrides.secretStore,
    oauthApp: overrides.oauthApp ?? null,
    oauthTimeoutMs,
    endpoints,
    settings,
    loopback: overrides.loopback,
    randomBytes: overrides.randomBytes ?? ((size: number) => new Uint8Array(nodeRandomBytes(size))),
    logger: overrides.logger ?? noopLogger,
    host: overrides.host,
    docker: overrides.docker,
    antigravityCompat: overrides.antigravityCompat === true,
  };
}
