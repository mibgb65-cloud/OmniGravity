import type { PluginError } from "./errors";

export type AccountId = string;

export interface OAuthAppConfig {
  clientId: string;
  clientSecret?: string;
  redirectUris?: string[];
  scopes?: string[];
  approved?: boolean;
  internalApiPermitted?: boolean;
}

export interface HostCapabilities {
  version: string;
  providerEnabled: boolean;
  hooks: {
    config?: boolean;
    authMethods?: boolean;
    authRefresh?: boolean;
    authUsage?: boolean;
    authLoader?: boolean;
    providerModels?: boolean;
    loopbackPaste?: boolean;
  };
  quotaQuery: "allowed" | "user_only" | "forbidden";
  routing: {
    queue: boolean;
    balanced: boolean;
    preferredTier: boolean;
    fixedAccount: boolean;
    maxAttempts?: number;
    retryClassification?: boolean;
  };
}

export interface HostCompatibilityBlocker {
  code: string;
  capability: string;
  detail: string;
  blocking: true;
}

export interface HostCompatibility {
  compatible: boolean;
  blockers: HostCompatibilityBlocker[];
  checked: string[];
}

export interface AuthRecord {
  type: "oauth";
  uid?: string;
  credentialRef: string;
  expires: number;
  subject: string;
  accountId?: string;
  email?: string;
  project?: string;
  plan?: string;
  tier?: string;
  authVersion: string;
  scopes?: string[];
  [key: string]: unknown;
}

export interface SecretRecord {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  [key: string]: unknown;
}

export interface SecretStore {
  readonly isProtected: boolean;
  // 存储端必须将比较与写入/删除作为一次原子操作。
  compareExchange(ref: string, expected: SecretRecord | null, next: SecretRecord | null): Promise<boolean>;
  get(ref: string): Promise<SecretRecord | null>;

}

export interface AuthCallbackSuccess {
  type: "success";
  uid?: string;
  credentialRef: string;
  expires: number;
  subject: string;
  email: string;
  project: string;
  plan: string;
  tier?: string;
  authVersion: string;
  scopes?: string[];
  accountId?: string;
  refresh?: string;
}

export interface AuthCallbackFailure {
  type: "failed";
  error: string;
  code?: string;
  blockers?: string[];
  cancelled?: boolean;
}

export type AuthCallbackResult = AuthCallbackSuccess | AuthCallbackFailure;

export interface AuthorizationSession {
  url: string;
  instructions: string;
  method: "auto" | "code";
  callback: (code?: string, options?: { signal?: AbortSignal }) => Promise<AuthCallbackResult>;
  cancel?: (reason?: string) => Promise<void> | void;
  opened?: boolean;
}

export interface UsageWindow {
  name: string;
  used?: number | null;
  resetsAt?: string;
  startsAt?: string;
  span?: number;
  models?: string[];
  notModels?: string[];
  family?: string;
  pool?: string;
  aside?: boolean;
  display?: string;
  [key: string]: unknown;
}

export interface UsageResult {
  kind?: "subscription" | "plan" | "balance";
  plan?: string;
  user?: string;
  windows?: UsageWindow[];
  error?: string;
  signIn?: "expired" | "kept" | "renewed";
  notRead?: boolean;
  [key: string]: unknown;
}

export interface UsageOptions {
  signal?: AbortSignal;
  printOnly?: boolean;
  asked?: boolean;
  usageCmdOnly?: boolean;
}

export interface ModelEntry {
  id?: string;
  name: string;
  provider?: { npm?: string; api?: string };
  /** 模型上下文窗口，供支持模型元数据的宿主显示。 */
  contextWindow?: number;
  limit?: { context: number; output: number };
  reasoning?: boolean;
  reasoningLevels?: string[];
  tool_call?: boolean;
  modalities?: { input: string[]; output: string[] };
  [key: string]: unknown;
}

export interface ProviderConfigEntry {
  name: string;
  npm: string;
  api?: string;
  website?: string;
  models: Record<string, ModelEntry>;
  [key: string]: unknown;
}

export interface ProviderConfig {
  provider: Record<string, ProviderConfigEntry>;
  [key: string]: unknown;
}

export interface PublishedModel {
  id: string;
  name: string;
  family: string;
  selected: boolean;
  capabilities?: Record<string, unknown>;
}

export interface RoutableModel extends ModelEntry {
  id: string;
  family: string;
}

export interface AccountCatalog {
  accountId: string;
  authVersion: string;
  project: string;
  fetchedAt: number;
  stale: boolean;
  published: PublishedModel[];
  routable: Record<string, RoutableModel>;
  raw?: unknown;
}

export interface ResolvedModel {
  requestedModel: string;
  upstreamModel: string;
  exact: boolean;
  family: string;
  effort?: string;
  tiered: boolean;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction?: number | null;
  remainingPercent?: number | null;
  resetsAt?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSnapshot {
  accountId: string;
  authVersion: string;
  fetchedAt: number;
  stale: boolean;
  groups: QuotaGroup[];
}

export interface RoutingConfig {
  mode: "queue" | "balanced";
  preferredTier?: "ultra-20x" | "ultra-5x" | "pro" | "free" | string;
  fixedAccount?: string;
  autoSwitch?: boolean;
}

export interface CandidateAccount {
  id: string;
  authVersion: string;
  project: string;
  plan: string;
  enabled?: boolean;
  authorized?: boolean;
  providerId?: string;
  source?: string;
  kind?: string;
  billingMode?: string;
  region?: string;
  apiKey?: boolean;
  credentialRef?: string;
  [key: string]: unknown;
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
    extra_content?: unknown;
  }>;
  [key: string]: unknown;
}

export interface ChatTool {
  type: string;
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
    strict?: boolean;
  };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  tool_choice?: unknown;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[];
  n?: number;
  parallel_tool_calls?: boolean;
  reasoning_effort?: string;
  [key: string]: unknown;
}

export interface AttemptContext {
  account: CandidateAccount;
  resolvedModel: ResolvedModel;
  request: ChatCompletionRequest;
  attempt: number;
}

export interface AttemptOutcome {
  kind: "success" | "error";
  response?: Response;
  error?: PluginError;
  acceptedBeforeFailure?: boolean;
  status?: number;
  retryAfter?: string | number;
  resetAt?: number;
  bodyKind?: string;
}

export interface SchedulerAttempt {
  accountId: string;
  authVersion: string;
  upstreamModel?: string;
  outcome: "success" | "error" | "skipped";
  code?: string;
}

export interface SchedulerResult {
  ok: boolean;
  response?: Response;
  error?: PluginError;
  attempts: SchedulerAttempt[];
}

export interface PluginHooks {
  "chat.headers"?: (input: { sessionID: string; provider: { options: { fetch?: unknown } } }, out: { headers: Record<string, string> }) => void;
  config?: (cfg: ProviderConfig) => Promise<void> | void;
  auth?: {
    provider: string;
    same?: (a: AuthRecord, b: AuthRecord) => boolean;
    methods: Array<Record<string, unknown>>;
    refresh?: (auth: AuthRecord, provider?: string) => Promise<Partial<AuthRecord> | undefined>;
    keepAlive?: boolean;
    refreshLead?: number;
    loader?: (getAuth: () => Promise<AuthRecord>, provider?: unknown) => Promise<{
      apiKey: string;
      baseURL: string;
      fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
    }>;
    usage?: (getAuth: () => Promise<AuthRecord>, info?: unknown, options?: UsageOptions) => Promise<UsageResult>;
    options?: unknown[];
    cli?: unknown;
    import?: (
      texts: string[],
      ctx?: { signal?: AbortSignal },
    ) => Promise<AuthCallbackResult[] | AuthCallbackResult>;
    importFrom?: string;
  };
  provider?: {
    id: string;
    models?: (p: ProviderConfigEntry, ctx: { auth: AuthRecord; local?: boolean; refresh?: boolean; signal?: AbortSignal }) => Promise<Record<string, ModelEntry>>;
  };
}
