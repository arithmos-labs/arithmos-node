import { createRpcGatewayServer } from "./rpc-gateway.mjs";

export const ARITHMOS_MAINNET_CHAIN_ID_HEX = "0x76aaea";

function positiveInteger(value, fallback, label) {
  const parsed = value === undefined || value === "" ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

export function buildRailwayRpcConfig(env = process.env) {
  const rawUpstreamUrl = env.ARITHMOS_RPC_UPSTREAM_URL?.trim();
  if (!rawUpstreamUrl) {
    throw new Error("ARITHMOS_RPC_UPSTREAM_URL is required.");
  }

  let upstream;
  try {
    upstream = new URL(rawUpstreamUrl);
  } catch {
    throw new Error("ARITHMOS_RPC_UPSTREAM_URL must be a valid HTTP URL.");
  }
  if (
    !["http:", "https:"].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password ||
    upstream.hash
  ) {
    throw new Error("ARITHMOS_RPC_UPSTREAM_URL must be HTTP(S) without credentials or a fragment.");
  }

  const allowRawTransactions = env.ARITHMOS_ALLOW_RAW_TRANSACTIONS === "true";
  const transactionSubmissionApproved =
    env.ARITHMOS_TX_SUBMISSION_APPROVED === "true";
  if (allowRawTransactions && !transactionSubmissionApproved) {
    throw new Error(
      "Raw transaction submission requires ARITHMOS_TX_SUBMISSION_APPROVED=true.",
    );
  }

  const host = env.HOST?.trim() || "0.0.0.0";
  const trustedProxyAddresses = (env.ARITHMOS_TRUSTED_PROXY_IPS ?? "")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);

  // ARITHMOS_RPC_MARKETS_ACCESS_KEY is a separate key for the Arithmos Markets
  // services, so it can be rotated without touching the other access keys.
  const unmeteredAccessKeys = [
    ...(env.ARITHMOS_RPC_ACCESS_KEYS ?? "").split(","),
    env.ARITHMOS_RPC_MARKETS_ACCESS_KEY ?? "",
  ]
    .map((key) => key.trim())
    .filter(Boolean);

  return {
    host,
    port: positiveInteger(env.PORT, 8080, "PORT"),
    upstreamUrl: upstream.toString(),
    basePath: "",
    expectedChainId: ARITHMOS_MAINNET_CHAIN_ID_HEX,
    networkName: "Arithmos Mainnet",
    blockStallTimeoutMs: positiveInteger(
      env.ARITHMOS_BLOCK_STALL_TIMEOUT_MS,
      30_000,
      "ARITHMOS_BLOCK_STALL_TIMEOUT_MS",
    ),
    rateLimitPerMinute: positiveInteger(
      env.ARITHMOS_RPC_RATE_LIMIT_PER_MINUTE,
      120,
      "ARITHMOS_RPC_RATE_LIMIT_PER_MINUTE",
    ),
    rateLimitBurst: positiveInteger(
      env.ARITHMOS_RPC_RATE_LIMIT_BURST,
      30,
      "ARITHMOS_RPC_RATE_LIMIT_BURST",
    ),
    trustedProxyAddresses,
    trustForwardedFor: env.ARITHMOS_TRUST_RAILWAY_PROXY === "true",
    allowRawTransactions:
      allowRawTransactions && transactionSubmissionApproved,
    unmeteredAccessKeys,
  };
}

export function createRailwayRpcServer(env = process.env, fetchImpl = fetch) {
  const { host, port, ...gatewayConfig } = buildRailwayRpcConfig(env);
  return {
    host,
    port,
    server: createRpcGatewayServer({ ...gatewayConfig, fetchImpl }),
  };
}

function start() {
  const { host, port, server } = createRailwayRpcServer();

  server.once("error", (error) => {
    process.stderr.write(`Arithmos RPC gateway failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    process.stdout.write(`Arithmos mainnet RPC gateway listening on ${host}:${port}.\n`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  try {
    start();
  } catch (error) {
    process.stderr.write(
      `Arithmos RPC gateway startup blocked: ${error instanceof Error ? error.message : "invalid configuration"}\n`,
    );
    process.exitCode = 1;
  }
}
