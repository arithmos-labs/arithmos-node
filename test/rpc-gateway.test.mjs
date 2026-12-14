import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { createRpcGatewayServer } from "../rpc-gateway/rpc-gateway.mjs";

async function withServers(upstreamHandler, run, gatewayOptions = {}) {
  const upstream = createServer(upstreamHandler);
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamPort = upstream.address().port;

  const gateway = createRpcGatewayServer({
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
    ...gatewayOptions,
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;

  try {
    await run(gatewayUrl);
  } finally {
    gateway.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await Promise.all([
      new Promise((resolve) => gateway.close(resolve)),
      new Promise((resolve) => upstream.close(resolve)),
    ]);
  }
}

test("public RPC forwards allowed calls and returns node health", async () => {
  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: method === "eth_chainId" ? "0x76aae9" : "0x2a",
    }));
  }, async (url) => {
    const rpc = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "eth_chainId",
        params: [],
      }),
    });
    assert.equal(rpc.status, 200);
    assert.deepEqual(await rpc.json(), { jsonrpc: "2.0", id: 7, result: "0x76aae9" });

    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      status: "ok",
      network: "Arithmos",
      chainId: "0x76aae9",
      blockNumber: "0x2a",
    });
  });
});

test("public RPC blocks privileged Besu methods", async () => {
  await withServers((_req, res) => {
    res.writeHead(500);
    res.end();
  }, async (url) => {
    const response = await fetch(`${url}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "qbft_proposeValidatorVote",
        params: [],
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32601, message: "Method not allowed" },
    });
  });
});

test("public RPC handles CORS, invalid content types and unknown routes", async () => {
  await withServers((_req, res) => {
    res.writeHead(500);
    res.end();
  }, async (url) => {
    const preflight = await fetch(`${url}/rpc`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

    const contentType = await fetch(`${url}/rpc`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(contentType.status, 415);

    const missing = await fetch(`${url}/unknown`, { method: "POST" });
    assert.equal(missing.status, 404);
  });
});

test("public RPC strips its deployment base path for health and JSON-RPC", async () => {
  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: method === "eth_chainId" ? "0x76aae9" : "0x2a",
    }));
  }, async (url) => {
    const rpc = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    assert.deepEqual(await rpc.json(), { jsonrpc: "2.0", id: 1, result: "0x76aae9" });

    const health = await fetch(`${url}/rpc/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).chainId, "0x76aae9");

    const readiness = await fetch(`${url}/rpc`);
    assert.equal(readiness.status, 200);
    assert.equal((await readiness.json()).blockNumber, "0x2a");
  }, { basePath: "/rpc" });
});

test("public RPC readiness stays unavailable until the node answers", async () => {
  await withServers((_req, res) => {
    res.writeHead(500);
    res.end();
  }, async (url) => {
    const readiness = await fetch(`${url}/rpc`);
    assert.equal(readiness.status, 503);
    assert.deepEqual(await readiness.json(), { status: "unavailable" });
  }, {
    basePath: "/rpc",
    fetchImpl: async () => new Response("unavailable", { status: 503 }),
  });
});

test("public RPC stays unavailable until validator startup is verified", async () => {
  let ready = false;

  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    const result = method === "eth_chainId" ? "0x76aae9" : "0x1";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }, async (url) => {
    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 503);
    assert.deepEqual(await health.json(), { status: "unavailable" });

    const rpc = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    assert.equal(rpc.status, 503);

    ready = true;
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
  }, {
    isReady: () => ready,
  });
});

test("public RPC readiness requires the configured chain ID and advancing blocks", async () => {
  let chainId = "0x76aae9";
  let blockNumber = 0n;
  let now = 1_000;

  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    const result = method === "eth_chainId" ? chainId : `0x${blockNumber.toString(16)}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }, async (url) => {
    const health = async () => fetch(`${url}/healthz`);

    assert.equal((await health()).status, 503, "genesis height is not a ready network");

    blockNumber = 1n;
    assert.equal((await health()).status, 200, "the first produced block makes the network ready");

    now += 15_001;
    assert.equal((await health()).status, 503, "a stalled block height becomes unhealthy");

    blockNumber = 2n;
    assert.equal((await health()).status, 200, "new block production restores readiness");

    chainId = "0x1234";
    assert.equal((await health()).status, 503, "a mismatched chain ID is never healthy");
  }, {
    blockStallTimeoutMs: 15_000,
    now: () => now,
  });
});

test("public RPC rejects oversized eth_getLogs ranges before forwarding", async () => {
  await withServers(() => {
    throw new Error("Oversized logs request must not reach the node.");
  }, async (url) => {
    const response = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "eth_getLogs",
        params: [{ fromBlock: "0x0", toBlock: "0x1000" }],
      }),
    });
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32602, message: "eth_getLogs block range exceeds 4096 blocks" },
    });
  });
});

test("public RPC blocks transaction submission unless explicitly enabled", async () => {
  await withServers((_req, res) => {
    res.writeHead(500);
    res.end();
  }, async (url) => {
    const response = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "eth_sendRawTransaction",
        params: ["0xdeadbeef"],
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id: 10,
      error: { code: -32601, message: "Method not allowed" },
    });
  });
});

test("public RPC rate-limits clients and charges for every batch entry", async () => {
  let now = 1_000;
  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: method === "eth_chainId" ? "0x76aae9" : "0x2a",
    }));
  }, async (url) => {
    const request = (payload) => fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const call = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };

    assert.equal((await request(call)).status, 200);
    assert.equal((await request(call)).status, 200);

    const batchResponse = await request([call, { ...call, id: 2 }]);
    assert.equal(batchResponse.status, 429);
    assert.ok(Number(batchResponse.headers.get("retry-after")) >= 1);

    now += 60_000;
    assert.equal((await request(call)).status, 200);
  }, {
    rateLimitPerMinute: 2,
    rateLimitBurst: 2,
    now: () => now,
  });
});

test("trusted proxy forwarding addresses keep rate limits separated by client", async () => {
  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: method === "eth_chainId" ? "0x76aae9" : "0x2a",
    }));
  }, async (url) => {
    const call = async (ip) => fetch(`${url}/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_chainId",
        params: [],
      }),
    });
    assert.equal((await call("198.51.100.1")).status, 200);
    assert.equal((await call("198.51.100.2")).status, 200);
    assert.equal((await call("198.51.100.1")).status, 429);
  }, {
    rateLimitPerMinute: 1,
    rateLimitBurst: 1,
    trustedProxyAddresses: ["127.0.0.1"],
  });
});

test("public RPC rejects unbounded eth_getLogs ranges", async () => {
  await withServers(() => {
    throw new Error("Unbounded logs request must not reach the node.");
  }, async (url) => {
    const response = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "eth_getLogs",
        params: [{ fromBlock: "earliest", toBlock: "latest" }],
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id: 11,
      error: {
        code: -32602,
        message: "eth_getLogs requires numeric fromBlock and toBlock values",
      },
    });
  });
});

test("RPC access keys skip only the rate limit, not the method allowlist", async () => {
  let now = 1_000;
  const accessKey = "k".repeat(40);
  await withServers(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id } = JSON.parse(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x2a" }));
  }, async (url) => {
    const request = (payload, key) => fetch(`${url}/`, {
      method: "POST",
      headers: key
        ? { "content-type": "application/json", "x-arithmos-rpc-key": key }
        : { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const call = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };

    assert.equal((await request(call)).status, 200);
    assert.equal((await request(call)).status, 429);
    assert.equal((await request(call, "wrong-key".repeat(5))).status, 429);
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await request(call, accessKey)).status, 200);
    }
    const blocked = await (await request(
      { jsonrpc: "2.0", id: 2, method: "admin_peers", params: [] },
      accessKey,
    )).json();
    assert.equal(blocked.error.code, -32601);
  }, {
    rateLimitPerMinute: 1,
    rateLimitBurst: 1,
    unmeteredAccessKeys: [accessKey],
    now: () => now,
  });
});

test("RPC access keys must be long enough", () => {
  assert.throws(
    () => createRpcGatewayServer({ unmeteredAccessKeys: ["short"] }),
    /at least 32 characters/,
  );
});
