export interface SignatureSeed {
  accountKey: string;
  model: string;
  id: string;
  name: string;
  args: unknown;
  signature: string;
  expiresAt?: number;
}

export interface ToolCallInput {
  id: string;
  name: string;
  arguments: string;
  args?: unknown;
  signature?: string;
}

export interface ToolContinuationState {
  conversationId?: string;
  accountKey?: string;
  model?: string;
  calls?: ToolCallInput[];
}

export class SignatureStore {
  constructor(_initial?: SignatureSeed[]) {}

  remember(_accountKey: string, _model: string, _calls: ToolCallInput[]): void {
    throw new Error("NOT_IMPLEMENTED: SignatureStore.remember");
  }

  resolve(_accountKey: string, _model: string, _call: { id: string; name: string; arguments: string; args?: unknown }): string | undefined {
    throw new Error("NOT_IMPLEMENTED: SignatureStore.resolve");
  }

  invalidateAccount(_accountId: string): void {
    throw new Error("NOT_IMPLEMENTED: SignatureStore.invalidateAccount");
  }

  invalidateAll(): void {
    throw new Error("NOT_IMPLEMENTED: SignatureStore.invalidateAll");
  }

  snapshot(): unknown {
    throw new Error("NOT_IMPLEMENTED: SignatureStore.snapshot");
  }
}

export function prepareToolContinuation(_input: {
  messages: unknown[];
  conversationId?: string;
  accountKey: string;
  model: string;
  signatures: SignatureStore;
}): ToolContinuationState {
  throw new Error("NOT_IMPLEMENTED: prepareToolContinuation");
}
