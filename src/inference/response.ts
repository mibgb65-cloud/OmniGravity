export interface ChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: unknown[];
  };
  finish_reason: string;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage?: Record<string, unknown>;
}

export interface ParseResponseOptions {
  model: string;
  family?: string;
  now?: number;
}

export interface ResponseAssemblerOptions {
  model: string;
  family?: string;
  now?: () => number;
  id?: string;
  maxTextBytes?: number;
  maxCalls?: number;
  onToolCalls?: (calls: unknown[]) => void;
}

export interface ResponseAssembler {
  accept(data: unknown): Record<string, unknown> | null;
  finish(): ChatCompletionResponse;
}

export function parseGenerateResponse(_raw: unknown, _options: ParseResponseOptions): ChatCompletionResponse {
  throw new Error("NOT_IMPLEMENTED: parseGenerateResponse");
}

export function createResponseAssembler(_options: ResponseAssemblerOptions): ResponseAssembler {
  throw new Error("NOT_IMPLEMENTED: createResponseAssembler");
}

export function chatUsage(
  _input: number,
  _output: number,
  _thinking: number,
  _total: number,
  _cached: number | null | undefined,
): Record<string, unknown> {
  throw new Error("NOT_IMPLEMENTED: chatUsage");
}
