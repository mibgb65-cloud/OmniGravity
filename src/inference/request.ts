import type { ChatCompletionRequest } from "../types";
import type { SignatureStore, ToolContinuationState } from "./tools";

export interface BuildRequestInput {
  request: ChatCompletionRequest;
  upstreamModel: string;
  project: string;
  stream: boolean;
  effort?: string;
  accountKey?: string;
  signatures?: SignatureStore;
  continuation?: ToolContinuationState;
  now?: number;
}

export interface UpstreamGenerateRequest {
  endpoint: string;
  body: string;
  envelope: Record<string, unknown>;
  systemText?: string;
}

export function validateChatRequest(_request: ChatCompletionRequest): void {
  throw new Error("NOT_IMPLEMENTED: validateChatRequest");
}

export function buildGenerateRequest(_input: BuildRequestInput): UpstreamGenerateRequest {
  throw new Error("NOT_IMPLEMENTED: buildGenerateRequest");
}
