import { isIP } from "node:net";

function normalizeAddress(address) {
  if (typeof address !== "string" || address.length === 0) return "unknown";
  let normalized = address.trim();
  if (normalized.startsWith("::ffff:")) normalized = normalized.slice(7);
  if (normalized.startsWith("[") && normalized.includes("]")) {
    normalized = normalized.slice(1, normalized.indexOf("]"));
  }
  return normalized;
}

export function resolveClientAddress(
  req,
  trustedProxyAddresses = new Set(),
  { trustForwardedFor = false } = {},
) {
  const remoteAddress = normalizeAddress(req.socket?.remoteAddress);
  if (!trustedProxyAddresses.has(remoteAddress) && !trustForwardedFor) {
    return remoteAddress;
  }

  const realIp = req.headers?.["x-real-ip"];
  if (typeof realIp === "string" && isIP(normalizeAddress(realIp)) !== 0) {
    return normalizeAddress(realIp);
  }
  const forwardedFor = req.headers?.["x-forwarded-for"];
  if (typeof forwardedFor !== "string" || forwardedFor.length > 512) {
    return remoteAddress;
  }

  // A trusted edge proxy appends the address it observed to this header.
  // Use the rightmost valid address so a client-supplied prefix is not trusted.
  const forwardedAddresses = forwardedFor.split(",").map(normalizeAddress);
  if (forwardedAddresses.length > 10) return remoteAddress;
  const clientAddress = forwardedAddresses.at(-1);
  if (!clientAddress || isIP(clientAddress) === 0) return remoteAddress;
  return clientAddress;
}

export function createTokenBucketLimiter({
  limitPerMinute = 120,
  burst = 30,
  maxClients = 10_000,
  now = () => Date.now(),
} = {}) {
  if (!Number.isFinite(limitPerMinute) || limitPerMinute <= 0) {
    throw new Error("Rate limit must be a positive number.");
  }
  if (!Number.isInteger(burst) || burst < 1) {
    throw new Error("Rate-limit burst must be a positive integer.");
  }
  if (!Number.isInteger(maxClients) || maxClients < 1) {
    throw new Error("Rate-limit client capacity must be a positive integer.");
  }

  const refillPerMs = limitPerMinute / 60_000;
  const buckets = new Map();

  function discardExpired(currentTime) {
    for (const [key, bucket] of buckets) {
      if (currentTime - bucket.updatedAt > 120_000) buckets.delete(key);
    }
  }

  return {
    consume(clientKey, cost = 1) {
      if (!Number.isInteger(cost) || cost < 1) {
        throw new Error("Rate-limit cost must be a positive integer.");
      }

      const currentTime = now();
      let bucket = buckets.get(clientKey);
      if (!bucket && buckets.size >= maxClients) {
        discardExpired(currentTime);
        if (buckets.size >= maxClients) {
          return { allowed: false, retryAfterSeconds: 60 };
        }
      }

      if (!bucket) {
        bucket = { tokens: burst, updatedAt: currentTime };
      } else {
        const elapsed = Math.max(0, currentTime - bucket.updatedAt);
        bucket.tokens = Math.min(burst, bucket.tokens + elapsed * refillPerMs);
        bucket.updatedAt = currentTime;
      }

      if (bucket.tokens < cost) {
        buckets.set(clientKey, bucket);
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((cost - bucket.tokens) / refillPerMs / 1000),
          ),
        };
      }

      bucket.tokens -= cost;
      buckets.set(clientKey, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens) };
    },
  };
}
