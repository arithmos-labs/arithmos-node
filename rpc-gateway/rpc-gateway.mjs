import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createTokenBucketLimiter, resolveClientAddress } from "./rpc-rate-limiter.mjs";

export const PUBLIC_RPC_METHODS = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getProof",
  "eth_getStorageAt",
  "eth_getTransactionByBlockHashAndIndex",
  "eth_getTransactionByBlockNumberAndIndex",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_maxPriorityFeePerGas",
  "eth_syncing",
  "net_version",
  "web3_clientVersion",
]);

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BATCH_SIZE = 20;
const MAX_LOG_BLOCK_SPAN = 4096n;
const MAX_UPSTREAM_CONCURRENT_REQUESTS = 32;
const ACCESS_KEY_HEADER = "x-arithmos-rpc-key";
const MIN_ACCESS_KEY_LENGTH = 32;

function digestAccessKey(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

// Access keys let named server-side clients (for example the Explorer
// indexer) skip the per-client rate limit. Method allowlists, batch limits,
// eth_getLogs range limits and the upstream concurrency cap still apply.
function createAccessKeyMatcher(keys) {
  const digests = keys.map((key) => {
    if (typeof key !== "string" || key.length < MIN_ACCESS_KEY_LENGTH) {
      throw new Error(`RPC access keys must be at least ${MIN_ACCESS_KEY_LENGTH} characters.`);
    }
    return digestAccessKey(key);
  });
  return (presented) => {
    if (digests.length === 0 || typeof presented !== "string" || presented.length === 0) {
      return false;
    }
    const candidate = digestAccessKey(presented);
    let matched = false;
    for (const digest of digests) {
      if (timingSafeEqual(candidate, digest)) matched = true;
    }
    return matched;
  };
}

function jsonResponse(res, status, value, extraHeaders = {}) {
  res.writeHead(status, {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(value));
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function getLogsRangeError(request) {
  if (request?.method !== "eth_getLogs") return null;
  const filter = request.params?.[0];
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
    return "eth_getLogs requires a bounded block filter";
  }
  if (typeof filter.blockHash === "string" && !("fromBlock" in filter) && !("toBlock" in filter)) {
    return null;
  }
  if (
    typeof filter.fromBlock !== "string" ||
    typeof filter.toBlock !== "string" ||
    !/^0x[0-9a-f]+$/i.test(filter.fromBlock) ||
    !/^0x[0-9a-f]+$/i.test(filter.toBlock)
  ) {
    return "eth_getLogs requires numeric fromBlock and toBlock values";
  }
  const from = BigInt(filter.fromBlock);
  const to = BigInt(filter.toBlock);
  if (to < from) return "eth_getLogs toBlock must not precede fromBlock";
  if (to - from + 1n > MAX_LOG_BLOCK_SPAN) {
    return "eth_getLogs block range exceeds 4096 blocks";
  }
  return null;
}

async function forwardRequest(request, upstreamUrl, fetchImpl, acquireSlot, allowedMethods) {
  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    request.jsonrpc !== "2.0" ||
    typeof request.method !== "string" ||
    !Array.isArray(request.params ?? [])
  ) {
    return rpcError(request?.id, -32600, "Invalid Request");
  }

  const id = Object.hasOwn(request, "id") ? request.id : null;
  if (!allowedMethods.has(request.method)) {
    return rpcError(id, -32601, "Method not allowed");
  }
  const logsRangeError = getLogsRangeError(request);
  if (logsRangeError) {
    return rpcError(id, -32602, logsRangeError);
  }

  const releaseSlot = acquireSlot();
  if (!releaseSlot) return rpcError(id, -32005, "RPC node is busy");

  try {
    const response = await fetchImpl(upstreamUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: request.method,
        params: request.params ?? [],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("UPSTREAM_HTTP_ERROR");
    const result = await response.json();
    return id === null ? null : result;
  } catch {
    return id === null ? null : rpcError(id, -32000, "RPC temporarily unavailable");
  } finally {
    releaseSlot();
  }
}

export function createRpcGatewayServer({
  upstreamUrl = "http://127.0.0.1:18545",
  fetchImpl = fetch,
  basePath = "",
  expectedChainId = "0x76aae9",
  networkName = "Arithmos",
  blockStallTimeoutMs = 15_000,
  rateLimitPerMinute = 120,
  rateLimitBurst = 30,
  trustedProxyAddresses = [],
  trustForwardedFor = false,
  allowRawTransactions = false,
  unmeteredAccessKeys = [],
  isReady = () => true,
  now = () => Date.now(),
} = {}) {
  if (!/^0x[0-9a-f]+$/i.test(expectedChainId)) {
    throw new Error("Expected chain ID must be a hexadecimal quantity.");
  }
  if (!Number.isInteger(blockStallTimeoutMs) || blockStallTimeoutMs < 1) {
    throw new Error("Block stall timeout must be a positive integer.");
  }

  const normalizedBasePath = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
  const allowedMethods = new Set(PUBLIC_RPC_METHODS);
  if (allowRawTransactions) allowedMethods.add("eth_sendRawTransaction");
  const trustedProxies = new Set(trustedProxyAddresses.map((address) =>
    address.startsWith("::ffff:") ? address.slice(7) : address
  ));
  const hasUnmeteredAccess = createAccessKeyMatcher(unmeteredAccessKeys);
  const rateLimiter = createTokenBucketLimiter({
    limitPerMinute: rateLimitPerMinute,
    burst: rateLimitBurst,
    now,
  });
  let activeUpstreamRequests = 0;
  let latestObservedBlock = null;
  let lastBlockProgressAt = null;
  const acquireSlot = () => {
    if (activeUpstreamRequests >= MAX_UPSTREAM_CONCURRENT_REQUESTS) return null;
    activeUpstreamRequests += 1;
    return () => { activeUpstreamRequests -= 1; };
  };
  const observeBlockProgress = (value) => {
    if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return false;
    const blockNumber = BigInt(value);
    if (blockNumber === 0n) return false;

    const observedAt = now();
    if (latestObservedBlock === null || blockNumber > latestObservedBlock) {
      latestObservedBlock = blockNumber;
      lastBlockProgressAt = observedAt;
      return true;
    }
    if (blockNumber < latestObservedBlock) return false;
    return observedAt - lastBlockProgressAt <= blockStallTimeoutMs;
  };

  return createServer(async (req, res) => {
    const requestPath = new URL(req.url ?? "/", "http://localhost").pathname;
    const pathname = normalizedBasePath && (
      requestPath === normalizedBasePath || requestPath.startsWith(`${normalizedBasePath}/`)
    )
      ? requestPath.slice(normalizedBasePath.length) || "/"
      : requestPath;
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    const unmetered = hasUnmeteredAccess(req.headers[ACCESS_KEY_HEADER]);
    const applyRateLimit = (cost) => {
      if (unmetered) return true;
      const clientAddress = resolveClientAddress(req, trustedProxies, {
        trustForwardedFor,
      });
      const decision = rateLimiter.consume(clientAddress, cost);
      if (decision.allowed) return true;
      jsonResponse(
        res,
        429,
        rpcError(null, -32005, "Client rate limit exceeded"),
        { "retry-after": String(decision.retryAfterSeconds) },
      );
      return false;
    };

    if (["/", "/rpc", "/healthz"].includes(pathname) && req.method === "GET") {
      if (!isReady()) {
        jsonResponse(res, 503, { status: "unavailable" });
        return;
      }
      if (!applyRateLimit(2)) return;
      try {
        const [chainId, blockNumber] = await Promise.all([
          forwardRequest({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }, upstreamUrl, fetchImpl, acquireSlot, allowedMethods),
          forwardRequest({ jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }, upstreamUrl, fetchImpl, acquireSlot, allowedMethods),
        ]);
        if (
          chainId?.error ||
          blockNumber?.error ||
          chainId?.result?.toLowerCase() !== expectedChainId.toLowerCase() ||
          !observeBlockProgress(blockNumber?.result)
        ) {
          throw new Error("UPSTREAM_UNAVAILABLE");
        }
        jsonResponse(res, 200, {
          status: "ok",
          network: networkName,
          chainId: chainId.result,
          blockNumber: blockNumber.result,
        });
      } catch {
        jsonResponse(res, 503, { status: "unavailable" });
      }
      return;
    }

    if ((pathname !== "/" && pathname !== "/rpc") || req.method !== "POST") {
      jsonResponse(res, 404, { error: "Not found" });
      return;
    }

    if (!isReady()) {
      jsonResponse(res, 503, { status: "unavailable" });
      return;
    }

    if (!applyRateLimit(1)) return;

    if (!req.headers["content-type"]?.includes("application/json")) {
      jsonResponse(res, 415, { error: "Expected application/json" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "BODY_TOO_LARGE";
      jsonResponse(res, tooLarge ? 413 : 400, {
        error: tooLarge ? "Request body too large" : "Invalid JSON",
      });
      return;
    }

    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH_SIZE) {
        jsonResponse(res, 400, rpcError(null, -32600, "Invalid batch"));
        return;
      }
      if (body.length > 1 && !applyRateLimit(body.length - 1)) return;
      const results = await Promise.all(
        body.map((request) => forwardRequest(request, upstreamUrl, fetchImpl, acquireSlot, allowedMethods)),
      );
      jsonResponse(res, 200, results.filter((result) => result !== null));
      return;
    }

    const result = await forwardRequest(body, upstreamUrl, fetchImpl, acquireSlot, allowedMethods);
    if (result === null) {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      });
      res.end();
      return;
    }
    jsonResponse(res, 200, result);
  });
}
