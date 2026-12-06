import { createHash } from "node:crypto";

const VISITOR_SET_KEY = "lan-bridge:unique-visitors";
const ADD_AND_COUNT_SCRIPT =
  "redis.call('SADD', KEYS[1], ARGV[1]); return redis.call('SCARD', KEYS[1])";

interface UpstashResponse {
  result?: unknown;
  error?: unknown;
}

export async function registerUniqueVisitor(visitorId: string): Promise<number> {
  const endpoint = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!endpoint || !token) {
    throw new Error("Visitor counter storage is not configured.");
  }

  const url = new URL(endpoint);
  if (url.protocol !== "https:") {
    throw new Error("Visitor counter storage must use HTTPS.");
  }

  const visitorHash = createHash("sha256").update(visitorId).digest("hex");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify([
      "EVAL",
      ADD_AND_COUNT_SCRIPT,
      "1",
      VISITOR_SET_KEY,
      visitorHash,
    ]),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`Visitor counter storage returned HTTP ${response.status}.`);
  }

  const result = await response.json() as UpstashResponse;
  if (result.error) {
    throw new Error("Visitor counter storage rejected the request.");
  }
  const count = typeof result.result === "number"
    ? result.result
    : typeof result.result === "string"
      ? Number(result.result)
      : Number.NaN;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("Visitor counter storage returned an invalid total.");
  }
  return count;
}
