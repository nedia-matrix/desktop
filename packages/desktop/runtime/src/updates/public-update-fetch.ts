import { isIP } from "node:net";
import {
  publicHttpsFetch,
  validatePublicHttpsUrl,
} from "../network/public-https-fetch.js";

export {
  isPublicAddress,
  resolvePublicAddresses,
} from "../network/public-https-fetch.js";

// Fail closed on unknown CDN hosts. Extend only after provider verification.
export const providerUpdateHosts = {
  github: new Set([
    "github.com",
    "api.github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
  ]),
  // Verified against public v0.3.2 attachment redirects; keep unsigned release
  // metadata downloads scoped to this provider. Signed payloads use manifest policy.
  gitee: new Set(["gitee.com", "foruda.gitee.com"]),
};

export function validatePublicUpdateUrl(value: string): URL {
  const url = validatePublicHttpsUrl(value);
  if ((url.port && url.port !== "443") || url.hash)
    throw new Error("更新地址必须使用默认 HTTPS 端口且不能包含片段");
  return url;
}

async function resolveUpdateIPv4(hostname: string, signal: AbortSignal) {
  const url = new URL("https://1.1.1.1/dns-query");
  url.search = new URLSearchParams({ name: hostname, type: "A" }).toString();
  const response = await publicHttpsFetch(url, {
    signal,
    headers: { Accept: "application/dns-json" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("更新域名的备用 DNS 查询失败");
  }
  const payload: {
    Status?: number;
    TC?: boolean;
    Answer?: Array<{ type: number; data: string }>;
  } = JSON.parse(
    Buffer.from(
      await readBoundedResponse(response, 16 * 1024, signal),
    ).toString("utf8"),
  );
  if (payload?.Status !== 0 || payload.TC || !Array.isArray(payload.Answer))
    return [];
  return payload.Answer.filter((record) => record?.type === 1).map(
    ({ data }) => ({
      address: typeof data === "string" && isIP(data) === 4 ? data : "",
      family: 4,
    }),
  );
}

export const publicUpdateFetch: typeof fetch = async (input, init) => {
  const url = validatePublicUpdateUrl(String(input));
  const { hostname } = url;
  const useFallback =
    providerUpdateHosts.github.has(hostname) ||
    providerUpdateHosts.gitee.has(hostname);
  return publicHttpsFetch(
    url,
    init,
    useFallback ? (signal) => resolveUpdateIPv4(hostname, signal) : undefined,
  );
};

export async function readBoundedResponse(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (!response.body) throw new Error("更新附件没有内容");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Cancel the body too: receiving headers does not mean a metadata request has completed.
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("更新元数据超过大小限制");
      chunks.push(value);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
