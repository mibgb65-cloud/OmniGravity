import type { AuthCallbackResult, AuthorizationSession } from "../types";
import type { ResolvedRuntime } from "../runtime";

export interface OAuthStartOptions {
  runtime: ResolvedRuntime;
  inputs?: Record<string, unknown>;
  signal?: AbortSignal;
  existingAccount?: { subject?: string; authVersion?: string };
  accountKey?: string;
}

export interface TokenResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

export function startLoopbackAuthorization(_options: OAuthStartOptions): Promise<AuthorizationSession> {
  throw new Error("NOT_IMPLEMENTED: startLoopbackAuthorization");
}

export function buildAuthorizationUrl(_input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes: string[];
}): string {
  throw new Error("NOT_IMPLEMENTED: buildAuthorizationUrl");
}

export function exchangeAuthorizationCode(_input: {
  runtime: ResolvedRuntime;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientId: string;
  clientSecret?: string;
  signal?: AbortSignal;
}): Promise<AuthCallbackResult> {
  throw new Error("NOT_IMPLEMENTED: exchangeAuthorizationCode");
}

export function refreshOAuthToken(_input: {
  runtime: ResolvedRuntime;
  refreshToken: string;
  clientId: string;
  clientSecret?: string;
  signal?: AbortSignal;
}): Promise<TokenResult> {
  throw new Error("NOT_IMPLEMENTED: refreshOAuthToken");
}
