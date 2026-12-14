import { PUBLIC_RPC_METHODS } from "../rpc-gateway/rpc-gateway.mjs";

function validateEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error("ARITHMOS_RPC_URL must be a valid HTTP(S) URL.");
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("RPC URLs must not contain credentials, query strings, or fragments.");
  }
  if (endpoint.protocol !== "https:") {
    const host = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
    if (endpoint.protocol !== "http:" || !isLoopback) {
      throw new Error("Non-loopback Arithmos RPC endpoints must use HTTPS.");
    }
  }
  return endpoint.toString();
}

function normalizeExpectedChainId(value) {
  const chainId = typeof value === "number" ? `0x${value.toString(16)}` : value;
  if (typeof chainId !== "string" || !/^0x[0-9a-f]+$/i.test(chainId)) {
    throw new Error("Expected Arithmos Chain ID must be a hexadecimal quantity or integer.");
  }
  return chainId.toLowerCase();
}

export function createArithmosRpcClient({
  rpcUrl = process.env.ARITHMOS_RPC_URL,
  expectedChainId = 7777001,
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  if (!rpcUrl) throw new Error("Set ARITHMOS_RPC_URL to the approved Arithmos RPC endpoint.");
  const endpoint = validateEndpoint(rpcUrl);
  const expected = normalizeExpectedChainId(expectedChainId);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("RPC timeout must be a positive integer.");
  }

  let nextId = 1;
  let networkCheck;

  async function rawRequest(method, params) {
    const id = nextId++;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error("Arithmos RPC request failed.");
    const payload = await response.json();
    if (payload?.id !== id || payload.jsonrpc !== "2.0") {
      throw new Error("Arithmos RPC returned an invalid response.");
    }
    if (payload.error) {
      throw new Error(`Arithmos RPC error: ${payload.error.message ?? "request failed"}`);
    }
    if (!Object.hasOwn(payload, "result")) {
      throw new Error("Arithmos RPC response has no result.");
    }
    return payload.result;
  }

  async function assertNetwork() {
    if (!networkCheck) {
      networkCheck = rawRequest("eth_chainId", []).then((chainId) => {
        if (typeof chainId !== "string" || chainId.toLowerCase() !== expected) {
          throw new Error("Arithmos RPC Chain ID does not match the configured network.");
        }
        return chainId.toLowerCase();
      }).catch((error) => {
        networkCheck = undefined;
        throw error;
      });
    }
    return networkCheck;
  }

  return Object.freeze({
    endpoint,
    expectedChainId: expected,
    assertNetwork,
    async request(method, params = []) {
      if (!PUBLIC_RPC_METHODS.has(method)) {
        throw new Error("RPC method is not allowed by the Arithmos read-only client.");
      }
      if (!Array.isArray(params)) {
        throw new Error("RPC parameters must be an array.");
      }
      if (method === "eth_chainId") return assertNetwork();
      await assertNetwork();
      return rawRequest(method, params);
    },
  });
}
