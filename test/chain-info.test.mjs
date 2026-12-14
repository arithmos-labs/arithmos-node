import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const chainInfo = JSON.parse(
  await readFile(new URL("../genesis/chain-info.json", import.meta.url), "utf8"),
);

test("published chain identity inputs stay distinct and use 18 decimal native units", () => {
  assert.equal(chainInfo.testnet.chainId, 7777001);
  assert.equal(chainInfo.testnet.networkId, 7777001);
  assert.equal(chainInfo.mainnet.chainId, 7777002);
  assert.equal(chainInfo.mainnet.networkId, 7777002);
  assert.notEqual(chainInfo.testnet.chainId, chainInfo.mainnet.chainId);
  for (const network of Object.values(chainInfo)) {
    assert.deepEqual(network.nativeCurrency, {
      name: "ARITHMOS",
      symbol: "ARITHM",
      decimals: 18,
    });
  }
});
