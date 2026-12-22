import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";

const script = new URL("../validator/entrypoint.sh", import.meta.url);
const address = `0x${"ab".repeat(20)}`;
const genesis = JSON.stringify({
  config: { chainId: 7777002, londonBlock: 0, qbft: { blockperiodseconds: 2 } },
  alloc: {},
});

test("Volume mounting stays in service settings, not the Dockerfile", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile.validator", import.meta.url), "utf8");
  assert.doesNotMatch(dockerfile, /^\s*VOLUME\b/m);
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "arithmos-validator-"));
  const volume = path.join(root, "volume");
  const bin = path.join(root, "mock-besu");
  const argsFile = path.join(root, "besu-args.txt");
  const generationCount = path.join(root, "key-generation-count.txt");
  const configCapture = path.join(root, "keygen-config-captured.json");
  const genesisPath = path.join(volume, "genesis.json");
  const keyPath = path.join(volume, "key");
  const procMounts = path.join(root, "mounts");
  await mkdir(volume);
  await writeFile(genesisPath, `${genesis}\n`);
  await writeFile(keyPath, `${"1".repeat(64)}\n`);
  await writeFile(procMounts, `tmpfs ${volume} tmpfs rw 0 0\n`);
  await writeFile(bin, `#!/usr/bin/env bash
set -e
if [[ "$1" == "operator" && "$2" == "generate-blockchain-config" ]]; then
  for arg in "$@"; do
    case "$arg" in
      --to=*) output_dir="\${arg#--to=}" ;;
      --config-file=*) config_file="\${arg#--config-file=}" ;;
    esac
  done
  printf 'generated\\n' >> "$MOCK_KEYGEN_COUNT_FILE"
  cp "$config_file" "$MOCK_KEYGEN_CONFIG_CAPTURE"
  mkdir -p "$output_dir/keys/0xvalidator"
  printf '%064d\\n' 1 > "$output_dir/keys/0xvalidator/key"
  exit 0
fi
if [[ "$1" == "public-key" && "$2" == "export-address" ]]; then
  printf 'INFO: derived address for key %s\\n' "$MOCK_VALIDATOR_ADDRESS"
  printf '%s\\n' "$MOCK_VALIDATOR_ADDRESS"
  printf 'INFO: address export completed\\n'
  exit 0
fi
printf '%s\\n' "$@" > "$MOCK_BESU_ARGS_FILE"
`);
  await chmod(bin, 0o755);
  const hash = createHash("sha256").update(`${genesis}\n`).digest("hex");
  const env = {
    ...process.env,
    ARITHMOS_VOLUME_DIR: volume,
    ARITHMOS_GENESIS_FILE: genesisPath,
    ARITHMOS_NODE_KEY_FILE: keyPath,
    ARITHMOS_DATA_DIR: path.join(volume, "data"),
    ARITHMOS_PROC_MOUNTS: procMounts,
    ARITHMOS_GENESIS_SHA256: hash,
    ARITHMOS_VALIDATOR_ADDRESS: address,
    ARITHMOS_P2P_HOST: "validator-1.internal",
    ARITHMOS_P2P_PORT: "30303",
    ARITHMOS_RPC_PORT: "18545",
    ARITHMOS_BOOTNODES: `enode://${"cd".repeat(64)}@validator-2.internal:30303`,
    BESU_BIN: bin,
    MOCK_VALIDATOR_ADDRESS: address,
    MOCK_BESU_ARGS_FILE: argsFile,
    MOCK_KEYGEN_COUNT_FILE: generationCount,
    MOCK_KEYGEN_CONFIG_CAPTURE: configCapture,
  };
  return { root, volume, keyPath, procMounts, argsFile, generationCount, configCapture, env };
}

async function run(fx) {
  return spawnSync("bash", [new URL(script).pathname], {
    env: fx.env,
    encoding: "utf8",
  });
}

test("The validator requires persistent volume, approved genesis hash, and matching key", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));

  const result = await run(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Chain ID 7777002/);
  const args = await readFile(fx.argsFile, "utf8");
  assert.match(args, /--network-id=7777002/);
  assert.match(args, /--p2p-host=validator-1\.internal/);
  assert.match(args, /--bootnodes=enode:\/\//);
  assert.match(args, /--rpc-http-host=0\.0\.0\.0/);
  assert.match(args, /--rpc-http-api=ETH,NET,WEB3/);
  assert.doesNotMatch(args, /QBFT/);
  assert.match((await readFile(fx.keyPath, "utf8")).trim(), /^[a-f0-9]{64}$/);
});

test("The validator fails when the data volume is not mounted", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  await writeFile(fx.procMounts, "tmpfs /some/other/path tmpfs rw 0 0\n");

  const result = await run(fx);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a mounted persistent volume/);
});

test("The validator seeds the public genesis file into its volume only when absent", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const genesisPath = path.join(fx.volume, "genesis.json");
  const seedPath = path.join(fx.root, "mainnet-genesis.json");
  await rm(genesisPath);
  await writeFile(seedPath, `${genesis}\n`);
  fx.env.ARITHMOS_GENESIS_SEED_FILE = seedPath;

  const result = await run(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(genesisPath, "utf8"), `${genesis}\n`);
  assert.match(await readFile(fx.argsFile, "utf8"), /--genesis-file=/);

  await writeFile(genesisPath, "different genesis\n");
  fx.env.ARITHMOS_GENESIS_SHA256 = "f".repeat(64);
  const mismatch = await run(fx);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /checksum does not match/);
});

test("The validator upgrades the volume genesis only to the approved genesis shipped in the image", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const genesisPath = path.join(fx.volume, "genesis.json");
  const seedPath = path.join(fx.root, "mainnet-genesis.json");
  const upgraded = JSON.stringify({
    config: { chainId: 7777002, londonBlock: 0, qbft: { blockperiodseconds: 2 }, transitions: { qbft: [{ block: 15768001, blockreward: "1" }] } },
    alloc: {},
  });
  await writeFile(seedPath, `${upgraded}\n`);
  fx.env.ARITHMOS_GENESIS_SEED_FILE = seedPath;
  const oldHash = fx.env.ARITHMOS_GENESIS_SHA256;

  // The old checksum keeps the old volume genesis: shipping a new image alone changes nothing.
  const unchanged = await run(fx);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(await readFile(genesisPath, "utf8"), `${genesis}\n`);

  // Approving the new checksum swaps the volume genesis for the image's copy and keeps a backup.
  fx.env.ARITHMOS_GENESIS_SHA256 = createHash("sha256").update(`${upgraded}\n`).digest("hex");
  const result = await run(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Upgraded the volume genesis/);
  assert.equal(await readFile(genesisPath, "utf8"), `${upgraded}\n`);
  assert.equal(await readFile(`${genesisPath}.${oldHash}.bak`, "utf8"), `${genesis}\n`);
});

test("Keygen writes one private key to the mounted volume and reports only its public address", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  await rm(fx.keyPath);
  fx.env.ARITHMOS_ACTION = "keygen";
  fx.env.ARITHMOS_KEYGEN_STAY_ALIVE = "false";

  const result = await run(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(address));
  assert.match(result.stdout, /not running a validator/);
  assert.match((await readFile(fx.keyPath, "utf8")).trim(), /^[a-f0-9]{64}$/);
  assert.equal((await readFile(fx.generationCount, "utf8")).trim(), "generated");
  assert.match(await readFile(fx.configCapture, "utf8"), /"chainId": 7777002/);
  assert.match(await readFile(fx.configCapture, "utf8"), /"count": 1/);
  assert.doesNotMatch(result.stdout, /1{32,}/);
  assert.equal((await readFile(path.join(fx.volume, ".keygen-ready"), "utf8")).length, 0);

  const keyBefore = await readFile(fx.keyPath, "utf8");
  const again = await run(fx);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await readFile(fx.keyPath, "utf8"), keyBefore);
  assert.equal((await readFile(fx.generationCount, "utf8")).trim(), "generated");
});

test("The validator rejects wrong chain ID, genesis checksum, or key address", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));

  const genesisPath = path.join(fx.volume, "genesis.json");
  await writeFile(genesisPath, `${JSON.stringify({
    config: { chainId: 7777001, londonBlock: 0, qbft: {} },
    alloc: {},
  })}\n`);
  const wrongChain = await run(fx);
  assert.notEqual(wrongChain.status, 0);
  assert.match(wrongChain.stderr, /checksum does not match/);

  const hash = createHash("sha256").update(await readFile(genesisPath)).digest("hex");
  fx.env.ARITHMOS_GENESIS_SHA256 = hash;
  const wrongId = await run(fx);
  assert.notEqual(wrongId.status, 0);
  assert.match(wrongId.stderr, /Chain ID must be 7777002/);

  fx.env.ARITHMOS_GENESIS_FILE = path.join(fx.volume, "genesis-original.json");
  await writeFile(fx.env.ARITHMOS_GENESIS_FILE, `${genesis}\n`);
  fx.env.ARITHMOS_GENESIS_SHA256 = createHash("sha256").update(`${genesis}\n`).digest("hex");
  fx.env.MOCK_VALIDATOR_ADDRESS = `0x${"ef".repeat(20)}`;
  const wrongAddress = await run(fx);
  assert.notEqual(wrongAddress.status, 0);
  assert.match(wrongAddress.stderr, /does not match ARITHMOS_VALIDATOR_ADDRESS/);
});

test("The validator creates its ML-DSA-65 seal key once on the volume and never prints it", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const pqKey = path.join(fx.volume, "key.mldsa65");

  const first = await run(fx);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Created the ML-DSA-65 seal key on the persistent volume\./);
  const seed = (await readFile(pqKey, "utf8")).trim();
  assert.match(seed, /^[a-f0-9]{64}$/);
  assert.ok(!first.stdout.includes(seed) && !first.stderr.includes(seed), "the seed is never printed");

  const second = await run(fx);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /Created the ML-DSA-65 seal key/);
  assert.equal((await readFile(pqKey, "utf8")).trim(), seed, "an existing key is kept");
});

test("The validator refuses a malformed or outside ML-DSA-65 key, and skips it when turned off", async (t) => {
  const fx = await fixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const pqKey = path.join(fx.volume, "key.mldsa65");

  await writeFile(pqKey, "not-a-seed\n");
  const bad = await run(fx);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /32-byte hex seed/);

  const outside = await run({ ...fx, env: { ...fx.env, ARITHMOS_PQ_KEY_FILE: path.join(fx.root, "elsewhere.mldsa65") } });
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr + outside.stdout, /inside the persistent volume/);

  await rm(pqKey);
  const off = await run({ ...fx, env: { ...fx.env, ARITHMOS_PQ_KEY: "off" } });
  assert.equal(off.status, 0, off.stderr);
  await assert.rejects(readFile(pqKey, "utf8"));
});
