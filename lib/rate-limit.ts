// Best-effort, per-instance rate limiting for the API routes.
//
// Serverless instances do not share memory, so a client spread across
// instances can exceed these numbers. A Vercel WAF rate-limit rule on /api/*
// is the robust control; this keeps one client from hammering the indexer
// through a single instance in the meantime.

type Bucket = { tokens: number; updatedAt: number };

export type RateLimitResult =
  | { ok: true }
  | { ok: false; retryAfterSeconds: number };

const MAX_TRACKED_CLIENTS = 5_000;

/** A token bucket per client: `capacity` requests in a burst, refilled at `refillPerSecond`. */
export function createRateLimiter(capacity: number, refillPerSecond: number) {
  const buckets = new Map<string, Bucket>();

  return function check(clientKey: string): RateLimitResult {
    const now = Date.now();
    let bucket = buckets.get(clientKey);
    if (bucket) {
      const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSeconds * refillPerSecond);
      bucket.updatedAt = now;
      // Re-insert so the map stays ordered from least to most recently seen.
      buckets.delete(clientKey);
    } else {
      bucket = { tokens: capacity, updatedAt: now };
    }
    buckets.set(clientKey, bucket);

    while (buckets.size > MAX_TRACKED_CLIENTS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }

    if (bucket.tokens < 1) {
      return {
        ok: false,
        retryAfterSeconds: Math.ceil((1 - bucket.tokens) / refillPerSecond),
      };
    }
    bucket.tokens -= 1;
    return { ok: true };
  };
}

/**
 * The client's IP address. On Vercel, x-real-ip and x-forwarded-for are set
 * by the platform. Elsewhere (local dev) they may be absent, in which case
 * every caller shares one bucket.
 */
export function clientAddress(request: Request): string {
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const first = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || "unknown";
}

export function tooManyRequests(retryAfterSeconds: number): Response {
  return Response.json(
    { error: "Too many requests" },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } }
  );
}
