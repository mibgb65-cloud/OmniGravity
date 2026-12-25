import http from "node:http";

export interface HttpGetResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export async function httpGet(
  rawUrl: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HttpGetResult> {
  const timeoutMs = options.timeoutMs ?? 2000;
  return new Promise<HttpGetResult>((resolve, reject) => {
    const req = http.get(rawUrl, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP_TIMEOUT: ${rawUrl}`));
    });
    req.on("error", (err) => reject(err));
    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error("HTTP_ABORTED"));
      } else {
        options.signal.addEventListener("abort", () => req.destroy(new Error("HTTP_ABORTED")), { once: true });
      }
    }
  });
}
