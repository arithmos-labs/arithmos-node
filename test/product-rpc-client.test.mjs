import assert from "node:assert/strict";
import test from "node:test";
import { createArithmosRpcClient } from "../devnet/product-rpc-client.mjs";

function rpcFetch(resolver) {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const request = JSON.parse(options.body);
    calls.push(request);
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: resolver(request),
    });
  };
  return { fetchImpl, calls };
}

test("product adapter verifies testnet identity before read-only calls", async () => {
  const { fetchImpl, calls } = rpcFetch(({ method }) =>
    method === "eth_chainId" ? "0x76aae9" : "0x2a"
  );
  const client = createArithmosRpcClient({
    rpcUrl: "http://127.0.0.1:8099/rpc",
    fetchImpl,
  });

  assert.equal(await client.request("eth_blockNumber"), "0x2a");
  assert.deepEqual(calls.map((call) => call.method), ["eth_chainId", "eth_blockNumber"]);
  assert.equal(calls[0].params.length, 0);
});

test("product adapter rejects a wrong network before reading data", async () => {
  const { fetchImpl, calls } = rpcFetch(() => "0x76aaea");
  const client = createArithmosRpcClient({
    rpcUrl: "http://127.0.0.1:8099/rpc",
    fetchImpl,
  });

  await assert.rejects(client.request("eth_blockNumber"), /Chain ID does not match/);
  assert.deepEqual(calls.map((call) => call.method), ["eth_chainId"]);
});

test("product adapter blocks transaction submission", async () => {
  const { fetchImpl, calls } = rpcFetch(() => "0x76aae9");
  const client = createArithmosRpcClient({
    rpcUrl: "https://rpc.example.test",
    fetchImpl,
  });

  await assert.rejects(
    client.request("eth_sendRawTransaction", ["0xdeadbeef"]),
    /RPC method is not allowed/,
  );
  assert.equal(calls.length, 0);
});

test("product adapter requires HTTPS outside loopback", () => {
  assert.throws(
    () => createArithmosRpcClient({ rpcUrl: "http://rpc.example.test" }),
    /must use HTTPS/,
  );
  assert.throws(
    () => createArithmosRpcClient({ rpcUrl: "https://user:pass@rpc.example.test" }),
    /must not contain credentials/,
  );
});
