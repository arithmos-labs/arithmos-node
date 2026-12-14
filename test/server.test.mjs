import assert from "node:assert/strict";
import test from "node:test";
import {
  ARITHMOS_MAINNET_CHAIN_ID_HEX,
  buildRailwayRpcConfig,
  createRailwayRpcServer,
} from "../rpc-gateway/server.mjs";
import { resolveClientAddress } from "../rpc-gateway/rpc-rate-limiter.mjs";

const validEnvironment = {
  ARITHMOS_RPC_UPSTREAM_URL: "http://arithmos-validator-1.railway.internal:18545",
};

test("Railway RPC defaults to the mainnet identity and root endpoint", () => {
  const config = buildRailwayRpcConfig(validEnvironment);
  assert.equal(ARITHMOS_MAINNET_CHAIN_ID_HEX, "0x76aaea");
  assert.equal(config.expectedChainId, "0x76aaea");
  assert.equal(config.basePath, "");
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.port, 8080);
  assert.equal(config.allowRawTransactions, false);
  assert.equal(config.trustForwardedFor, false);
});

test("Railway RPC requires a valid upstream URL", () => {
  assert.throws(() => buildRailwayRpcConfig({}), /ARITHMOS_RPC_UPSTREAM_URL is required/);
  assert.throws(
    () => buildRailwayRpcConfig({
      ARITHMOS_RPC_UPSTREAM_URL: "https://user:password@rpc.example.invalid",
    }),
    /without credentials/,
  );
  assert.throws(
    () => buildRailwayRpcConfig({
      ARITHMOS_RPC_UPSTREAM_URL: "file:///etc/passwd",
    }),
    /HTTP\(S\)/,
  );
});

test("raw transaction forwarding stays disabled until both switches are set", () => {
  assert.throws(
    () => buildRailwayRpcConfig({
      ...validEnvironment,
      ARITHMOS_ALLOW_RAW_TRANSACTIONS: "true",
    }),
    /requires ARITHMOS_TX_SUBMISSION_APPROVED/,
  );
  assert.equal(
    buildRailwayRpcConfig({
      ...validEnvironment,
      ARITHMOS_ALLOW_RAW_TRANSACTIONS: "true",
      ARITHMOS_TX_SUBMISSION_APPROVED: "true",
    }).allowRawTransactions,
    true,
  );
});

test("Railway X-Forwarded-For uses the rightmost valid address only when trusted", () => {
  const req = {
    socket: { remoteAddress: "10.0.0.10" },
    headers: {
      "x-forwarded-for": "198.51.100.45, 203.0.113.24",
    },
  };
  assert.equal(resolveClientAddress(req), "10.0.0.10");
  assert.equal(
    resolveClientAddress(req, new Set(), { trustForwardedFor: true }),
    "203.0.113.24",
  );
  assert.equal(
    resolveClientAddress(
      { ...req, headers: { "x-forwarded-for": "198.51.100.45, invalid" } },
      new Set(),
      { trustForwardedFor: true },
    ),
    "10.0.0.10",
  );
});

test("Railway RPC serves health and JSON-RPC at the root path", async (t) => {
  const mockFetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    const result = request.method === "eth_chainId"
      ? ARITHMOS_MAINNET_CHAIN_ID_HEX
      : request.method === "eth_blockNumber"
        ? "0x1"
        : null;
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result,
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const { server } = createRailwayRpcServer(validEnvironment, mockFetch);
  server.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const healthResponse = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.chainId, ARITHMOS_MAINNET_CHAIN_ID_HEX);
  assert.equal(health.network, "Arithmos Mainnet");

  const rpcResponse = await fetch(`${baseUrl}/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    }),
  });
  assert.equal(rpcResponse.status, 200);
  assert.equal((await rpcResponse.json()).result, ARITHMOS_MAINNET_CHAIN_ID_HEX);
});

test("Railway RPC reads comma-separated access keys", () => {
  const key1 = "a".repeat(40);
  const key2 = "b".repeat(40);
  const config = buildRailwayRpcConfig({
    ARITHMOS_RPC_UPSTREAM_URL: "http://validator.internal:18545",
    ARITHMOS_RPC_ACCESS_KEYS: ` ${key1}, ${key2} ,`,
  });
  assert.deepEqual(config.unmeteredAccessKeys, [key1, key2]);
  assert.deepEqual(
    buildRailwayRpcConfig({ ARITHMOS_RPC_UPSTREAM_URL: "http://validator.internal:18545" }).unmeteredAccessKeys,
    [],
  );
});

test("adds the separate Markets access key to the unmetered keys", () => {
  const key1 = "a".repeat(40);
  const markets = "m".repeat(48);
  const config = buildRailwayRpcConfig({
    ARITHMOS_RPC_UPSTREAM_URL: "http://validator.internal:18545",
    ARITHMOS_RPC_ACCESS_KEYS: key1,
    ARITHMOS_RPC_MARKETS_ACCESS_KEY: ` ${markets} `,
  });
  assert.deepEqual(config.unmeteredAccessKeys, [key1, markets]);
});
