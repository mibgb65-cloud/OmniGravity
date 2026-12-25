export interface TransformSseOptions {
  model: string;
  family?: string;
  signal?: AbortSignal;
  now?: () => number;
  maxLineBytes?: number;
  maxTextBytes?: number;
  maxCalls?: number;
  timeoutMs?: number;
}

export function transformUpstreamToChatSse(_upstream: Response, _options: TransformSseOptions): Response {
  throw new Error("NOT_IMPLEMENTED: transformUpstreamToChatSse");
}

export function transformUpstreamJsonToChat(
  _upstream: Response,
  _options: { model: string; family?: string; now?: () => number },
): Promise<Response> {
  throw new Error("NOT_IMPLEMENTED: transformUpstreamJsonToChat");
}
