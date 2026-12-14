import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRpcGatewayServer } from "../rpc-gateway/rpc-gateway.mjs";
import { NETWORK_IDENTITIES } from "./snapshot-worker.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const devnetScript = path.join(root, "scripts/devnet.sh");
const snapshotWorker = fileURLToPath(new URL("./snapshot-worker.mjs", import.meta.url));
const networkMode = process.env.ARITHMOS_NETWORK ?? "testnet";
const identity = NETWORK_IDENTITIES[networkMode];
if (!identity) throw new Error("Unsupported Arithmos network mode.");

const chainIdHex = `0x${identity.chainId.toString(16)}`;
const rpcPort = networkMode === "mainnet-local" ? 28545 : 18545;
const stateDir = process.env.ARITHMOS_DEVNET_STATE_DIR ??
  path.join(root, "generated", identity.name);
const genesisFile = path.join(stateDir, "networkFiles/genesis.json");
const identityFile = path.join(stateDir, "checkpoint-identity.json");
const verificationMarker = path.join(stateDir, ".checkpoint-verified");
const checkpointRoot = process.env.ARITHMOS_CHECKPOINT_ROOT ??
  path.join(root, "private-checkpoints");
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 8099);
const allowLocalMainnetTest = networkMode === "mainnet-local" &&
  process.env.ARITHMOS_MAINNET_LOCAL_TEST === "true";
const allowFreshTestnet = networkMode === "testnet" &&
  process.env.ARITHMOS_TESTNET_NEW_GENESIS_APPROVED === "true" &&
  process.env.ARITHMOS_TESTNET_STATE_LOSS_ACKNOWLEDGED === "true";
const allowPublicTestnetRpc = networkMode === "testnet" &&
  process.env.ARITHMOS_TESTNET_PUBLIC_HTTPS_RPC_APPROVED === "true";

if (
  host !== "127.0.0.1" &&
  (!allowPublicTestnetRpc || networkMode !== "testnet")
) {
  throw new Error("Only an explicitly approved testnet RPC may bind beyond loopback.");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Invalid RPC gateway port.");
}

let startupComplete = false;
const gateway = createRpcGatewayServer({
  upstreamUrl: `http://127.0.0.1:${rpcPort}`,
  basePath: process.env.BASE_PATH ?? "/rpc",
  expectedChainId: chainIdHex,
  networkName: identity.displayName,
  rateLimitPerMinute: Number(process.env.ARITHMOS_RPC_RATE_LIMIT_PER_MINUTE ?? 120),
  rateLimitBurst: Number(process.env.ARITHMOS_RPC_RATE_LIMIT_BURST ?? 30),
  trustedProxyAddresses: (process.env.ARITHMOS_TRUSTED_PROXY_IPS ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean),
  allowRawTransactions: process.env.ARITHMOS_ALLOW_RAW_TRANSACTIONS === "true",
  isReady: () => startupComplete,
});

let stopping = false;
let networkStarted = false;
let server;
let startupPromise;

function runProcess(command, args, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      env: process.env,
    });
    let stdout = "";
    if (capture) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.resume();
    }
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${command} exited (${signal ?? code})`));
    });
  });
}

function runDevnetCommand(command) {
  return runProcess("bash", [devnetScript, command]);
}

function runSnapshotCommand(command, ...args) {
  return runProcess(process.execPath, [
    snapshotWorker,
    command,
    networkMode,
    ...args,
  ], { capture: true });
}

async function jsonRpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${rpcPort}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Local validator RPC is unavailable.");
  const payload = await response.json();
  if (payload.error || payload.result === undefined) {
    throw new Error("Local validator RPC returned an invalid result.");
  }
  return payload.result;
}

function validateIdentityManifest(manifest) {
  if (
    !manifest ||
    manifest.network !== identity.name ||
    manifest.chainId !== identity.chainId ||
    !/^0x[0-9a-f]{64}$/i.test(manifest.genesisHash ?? "") ||
    !/^0x[0-9a-f]+$/i.test(manifest.blockNumber ?? "") ||
    !/^0x[0-9a-f]{64}$/i.test(manifest.blockHash ?? "") ||
    !Array.isArray(manifest.validators) ||
    manifest.validators.length !== 4 ||
    manifest.validators.some((address) => !/^0x[0-9a-f]{40}$/i.test(address))
  ) {
    throw new Error("Checkpoint identity manifest is missing or does not match this network.");
  }
  const validators = manifest.validators.map((address) => address.toLowerCase());
  if (new Set(validators).size !== validators.length) {
    throw new Error("Checkpoint identity manifest contains duplicate validators.");
  }
  return { ...manifest, validators };
}

async function readIdentityManifest(directory = stateDir) {
  return validateIdentityManifest(
    JSON.parse(await readFile(path.join(directory, "checkpoint-identity.json"), "utf8")),
  );
}

async function verifyStateFiles(directory) {
  const manifest = await readIdentityManifest(directory);
  const genesisPath = path.join(directory, "networkFiles/genesis.json");
  const genesis = JSON.parse(await readFile(genesisPath, "utf8"));
  const genesisChainId = genesis?.config?.chainId ?? genesis?.genesis?.config?.chainId;
  if (genesisChainId !== identity.chainId) {
    throw new Error("Checkpoint genesis Chain ID does not match the selected network.");
  }

  const keyRoot = path.join(directory, "networkFiles/keys");
  const keyDirectories = (await readdir(keyRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name.replace(/^0x/i, "").toLowerCase())
    .sort();
  const expectedValidators = manifest.validators
    .map((address) => address.replace(/^0x/i, "").toLowerCase())
    .sort();
  if (
    keyDirectories.length !== expectedValidators.length ||
    keyDirectories.some((address, index) => address !== expectedValidators[index])
  ) {
    throw new Error("Checkpoint validator keys do not match the transferred identity manifest.");
  }
  for (let index = 1; index <= 4; index += 1) {
    const keyPath = path.join(directory, `node-${index}/data/key`);
    if (!existsSync(keyPath)) throw new Error("Checkpoint validator data is incomplete.");
  }
  return manifest;
}

async function verifyLocalCandidateFiles(directory) {
  const genesis = JSON.parse(await readFile(path.join(directory, "networkFiles/genesis.json"), "utf8"));
  const genesisChainId = genesis?.config?.chainId ?? genesis?.genesis?.config?.chainId;
  if (genesisChainId !== identity.chainId) {
    throw new Error("Local candidate genesis Chain ID does not match the selected network.");
  }
  const keyRoot = path.join(directory, "networkFiles/keys");
  const keyDirectories = (await readdir(keyRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (keyDirectories.length !== 4) {
    throw new Error("Local candidate must contain exactly four generated validator keys.");
  }
  for (let index = 1; index <= 4; index += 1) {
    const keyPath = path.join(directory, `node-${index}/data/key`);
    if (!existsSync(keyPath)) throw new Error("Local candidate validator data is incomplete.");
  }
}

async function verifyRuntimeCheckpoint(manifest) {
  const chainId = await jsonRpc("eth_chainId");
  if (chainId.toLowerCase() !== chainIdHex) {
    throw new Error("Restored validator RPC reports the wrong Chain ID.");
  }

  const genesis = await jsonRpc("eth_getBlockByNumber", ["0x0", false]);
  if (genesis?.hash?.toLowerCase() !== manifest.genesisHash.toLowerCase()) {
    throw new Error("Restored genesis hash does not match the transferred identity manifest.");
  }

  const checkpointBlock = await jsonRpc("eth_getBlockByNumber", [manifest.blockNumber, false]);
  if (checkpointBlock?.hash?.toLowerCase() !== manifest.blockHash.toLowerCase()) {
    throw new Error("Restored checkpoint block hash does not match the transferred identity manifest.");
  }

  const validators = await jsonRpc("qbft_getValidatorsByBlockNumber", [manifest.blockNumber]);
  const actualValidators = Array.isArray(validators)
    ? validators.map((address) => address.toLowerCase()).sort()
    : [];
  const expectedValidators = [...manifest.validators].sort();
  if (
    actualValidators.length !== expectedValidators.length ||
    actualValidators.some((address, index) => address !== expectedValidators[index])
  ) {
    throw new Error("Restored validator set does not match the transferred identity manifest.");
  }
}

async function writeVerificationMarker(manifest) {
  const digest = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  await writeFile(verificationMarker, `${digest}\n`, { mode: 0o600 });
}

async function restoreStoredState() {
  await mkdir(path.dirname(stateDir), { recursive: true, mode: 0o700 });
  const tempDir = await mkdtemp(
    path.join(path.dirname(stateDir), ".arithmos-checkpoint-restore-"),
  );
  const archivePath = path.join(tempDir, "state.tar.gz");
  const stagedState = path.join(tempDir, "state");
  try {
    await runSnapshotCommand("download", archivePath);
    const listing = await runProcess("tar", ["-tzf", archivePath], { capture: true });
    const entries = listing.split("\n").filter(Boolean);
    if (
      entries.length === 0 ||
      entries.length > 250_000 ||
      entries.some((entry) => path.posix.isAbsolute(entry) || entry.split("/").includes(".."))
    ) {
      throw new Error("Checkpoint archive contains an unsafe or unreasonable file list.");
    }

    await mkdir(stagedState, { recursive: true, mode: 0o700 });
    await runProcess("tar", [
      "--no-same-owner",
      "--no-same-permissions",
      "-xzf",
      archivePath,
      "-C",
      stagedState,
    ]);
    const manifest = await verifyStateFiles(stagedState);
    if (existsSync(stateDir)) {
      throw new Error("Local state already exists; refusing to overwrite it with a checkpoint.");
    }
    await rename(stagedState, stateDir);
    return manifest;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function ensureStateReady() {
  if (existsSync(stateDir)) {
    if (!existsSync(genesisFile)) {
      throw new Error("Local network state is incomplete; refusing to replace it.");
    }
    if (
      networkMode === "mainnet-local" &&
      allowLocalMainnetTest &&
      !existsSync(identityFile)
    ) {
      await verifyLocalCandidateFiles(stateDir);
      return null;
    }
    const manifest = await verifyStateFiles(stateDir);
    const marker = await readFile(verificationMarker, "utf8").catch(() => "");
    const expectedMarker = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    if (marker.trim() !== expectedMarker) {
      throw new Error("Existing local state has no successful checkpoint verification record.");
    }
    return manifest;
  }

  const snapshotStatus = await runSnapshotCommand("status");
  if (snapshotStatus === "available") return restoreStoredState();
  if (
    (networkMode === "mainnet-local" && allowLocalMainnetTest) ||
    (networkMode === "testnet" && allowFreshTestnet)
  ) return null;
  throw new Error(
    "No transferred checkpoint is available; testnet startup is blocked. Request a secure checkpoint transfer.",
  );
}

async function refreshCheckpointIdentity() {
  const [chainId, genesis, latest] = await Promise.all([
    jsonRpc("eth_chainId"),
    jsonRpc("eth_getBlockByNumber", ["0x0", false]),
    jsonRpc("eth_getBlockByNumber", ["latest", false]),
  ]);
  if (
    chainId.toLowerCase() !== chainIdHex ||
    typeof genesis?.hash !== "string" ||
    typeof latest?.hash !== "string"
  ) {
    throw new Error("Cannot create a checkpoint identity from the active network.");
  }
  const validators = await jsonRpc("qbft_getValidatorsByBlockNumber", ["latest"]);
  const manifest = validateIdentityManifest({
    network: identity.name,
    chainId: identity.chainId,
    genesisHash: genesis.hash,
    blockNumber: latest.number,
    blockHash: latest.hash,
    validators,
  });
  const temporaryPath = `${identityFile}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, identityFile);
  await writeVerificationMarker(manifest);
  return manifest;
}

async function createArchive() {
  const tempDir = await mkdtemp(path.join(tmpdir(), "arithmos-checkpoint-save-"));
  const archivePath = path.join(tempDir, "state.tar.gz");
  try {
    await runProcess("tar", ["-czf", archivePath, "--one-file-system", "-C", stateDir, "."]);
    return { tempDir, archivePath };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function storeCurrentState() {
  if (!existsSync(genesisFile)) return;
  const { tempDir, archivePath } = await createArchive();
  try {
    await runSnapshotCommand("upload", archivePath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function stop(signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  startupComplete = false;
  if (server) {
    server.close();
    server.closeAllConnections?.();
  }
  try {
    if (startupPromise) await startupPromise.catch(() => {});
    if (networkStarted) {
      await refreshCheckpointIdentity();
      await runDevnetCommand("stop");
      networkStarted = false;
      await storeCurrentState();
    }
  } catch {
    process.stderr.write("Arithmos shutdown did not complete; validator state was not replaced.\n");
    process.exitCode = 1;
  }
  process.stderr.write(`Arithmos ${identity.name} service stopped after ${signal}.\n`);
}

process.once("SIGTERM", () => void stop("SIGTERM").finally(() => process.exit()));
process.once("SIGINT", () => void stop("SIGINT").finally(() => process.exit()));

gateway.maxConnections = 256;
gateway.headersTimeout = 10_000;
gateway.requestTimeout = 30_000;
gateway.keepAliveTimeout = 5_000;
server = gateway.listen(port, host, () => {
  process.stdout.write(`Arithmos ${identity.name} RPC gateway is listening on loopback.\n`);
});

server.on("error", async (error) => {
  process.stderr.write(`Arithmos RPC gateway failed: ${error.message}\n`);
  await stop("gateway error");
  process.exit(1);
});

startupPromise = (async () => {
  const checkpointManifest = await ensureStateReady();
  if (networkMode === "mainnet-local" && !allowLocalMainnetTest) {
    throw new Error("Mainnet-local mode requires explicit local-test authorization.");
  }
  await runDevnetCommand("start");
  networkStarted = true;
  if (checkpointManifest) {
    await verifyRuntimeCheckpoint(checkpointManifest);
    await writeVerificationMarker(checkpointManifest);
  } else {
    await refreshCheckpointIdentity();
  }
  startupComplete = true;
})();

try {
  await startupPromise;
} catch (error) {
  if (networkStarted) {
    await runDevnetCommand("stop").catch(() => {});
    networkStarted = false;
  }
  const message = error instanceof Error ? error.message : "unknown startup error";
  process.stderr.write(`Arithmos service startup failed: ${message}\n`);
  server.close();
  throw error;
}
