import { randomUUID } from "node:crypto";
import type { PluginHooks } from "../types";

const HEADER = "x-omnigravity-ticket";

// host.js:fetchAs 只把 session 交给 chat.headers；它的输出覆盖请求头。
// 不转发原会话，签发仅本次、仅该 loader 可以消费的随机票据。
export class HostSessions {
  private readonly loaders = new WeakSet<object>();
  private readonly tickets = new Map<string, { loader: object; session: string; until: number }>();

  register(loader: object) { this.loaders.add(loader); }

  headers: NonNullable<PluginHooks["chat.headers"]> = ({ sessionID, provider }, out) => {
    const loader = provider?.options?.fetch;
    if (typeof loader !== "function" || !this.loaders.has(loader)) return;
    out.headers[HEADER] = "";
    if (typeof sessionID !== "string" || !sessionID.trim() || sessionID.length > 512) return;
    // gateway.conversationID 在没有会话时会哈希首条消息，它不是独立会话标识。
    if (/^magpie-[0-9a-f]{24}$/i.test(sessionID)) return;
    const now = Date.now();
    for (const [id, item] of this.tickets) if (item.until <= now) this.tickets.delete(id);
    if (this.tickets.size >= 1024) return;
    const ticket = randomUUID();
    this.tickets.set(ticket, { loader, session: sessionID, until: now + 30000 });
    out.headers[HEADER] = ticket;
  };

  take(loader: object, headers?: HeadersInit): string {
    const key = new Headers(headers).get(HEADER) ?? "";
    const item = this.tickets.get(key);
    this.tickets.delete(key);
    return item && item.loader === loader && item.until > Date.now() ? item.session : "";
  }
}
