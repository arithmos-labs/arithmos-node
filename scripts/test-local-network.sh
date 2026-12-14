#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="${1:-}"
SERVICE="$ROOT_DIR/devnet/testnet-service.mjs"
SNAPSHOT_WORKER="$ROOT_DIR/devnet/snapshot-worker.mjs"

case "$MODE" in
  testnet)
    NETWORK_NAME="arithmos-testnet"
    CHAIN_ID_HEX="0x76aae9"
    CHAIN_ID_DECIMAL=7777001
    GATEWAY_PORT=18699
    ;;
  mainnet-local)
    NETWORK_NAME="arithmos-mainnet-local"
    CHAIN_ID_HEX="0x76aaea"
    CHAIN_ID_DECIMAL=7777002
    GATEWAY_PORT=28699
    ;;
  *)
    printf 'Usage: bash scripts/test-local-network.sh {testnet|mainnet-local}\n' >&2
    exit 2
    ;;
esac

STATE_DIR="${ARITHMOS_E2E_STATE_DIR:-$ROOT_DIR/generated/$NETWORK_NAME}"
TEST_ROOT="$ROOT_DIR/generated/$NETWORK_NAME-e2e"
RECOVERY_STATE_DIR="$TEST_ROOT/restored-state"
CHECKPOINT_ROOT="${ARITHMOS_E2E_CHECKPOINT_ROOT:-$ROOT_DIR/private-checkpoints}"
SERVICE_PID=""
SERVICE_LOG="$TEST_ROOT/service.log"

cleanup() {
  if [[ -n "$SERVICE_PID" ]] && kill -0 "$SERVICE_PID" 2>/dev/null; then
    kill -TERM "$SERVICE_PID" 2>/dev/null || true
    wait "$SERVICE_PID" || true
  fi
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

if [[ -e "$TEST_ROOT" ]]; then
  printf 'The dedicated local test directory already exists; inspect it before retrying.\n' >&2
  exit 1
fi

mkdir -m 700 -p "$TEST_ROOT"

start_service() {
  local state_dir="$1"
  if [[ "$MODE" == "testnet" ]]; then
    ARITHMOS_TESTNET_NEW_GENESIS_APPROVED=true \
      ARITHMOS_TESTNET_STATE_LOSS_ACKNOWLEDGED=true \
      ARITHMOS_NETWORK="$MODE" \
      ARITHMOS_DEVNET_STATE_DIR="$state_dir" \
      ARITHMOS_CHECKPOINT_ROOT="$CHECKPOINT_ROOT" \
      HOST=127.0.0.1 \
      PORT="$GATEWAY_PORT" \
      node "$SERVICE" >"$SERVICE_LOG" 2>&1 &
  else
    ARITHMOS_MAINNET_LOCAL_TEST=true \
      ARITHMOS_NETWORK="$MODE" \
      ARITHMOS_DEVNET_STATE_DIR="$state_dir" \
      ARITHMOS_CHECKPOINT_ROOT="$CHECKPOINT_ROOT" \
      HOST=127.0.0.1 \
      PORT="$GATEWAY_PORT" \
      node "$SERVICE" >"$SERVICE_LOG" 2>&1 &
  fi
  SERVICE_PID="$!"

  for _ in $(seq 1 90); do
    if ! kill -0 "$SERVICE_PID" 2>/dev/null; then
      cat "$SERVICE_LOG" >&2
      return 1
    fi
    local response
    response="$(curl --silent --max-time 2 "http://127.0.0.1:$GATEWAY_PORT/rpc/healthz" || true)"
    if [[ "$response" == *"\"chainId\":\"$CHAIN_ID_HEX\""* && "$response" == *'"blockNumber":"0x'* ]]; then
      printf '%s\n' "$response"
      return 0
    fi
    sleep 1
  done
  cat "$SERVICE_LOG" >&2
  printf 'Local %s RPC did not become healthy.\n' "$MODE" >&2
  return 1
}

stop_service() {
  local pid="$SERVICE_PID"
  SERVICE_PID=""
  kill -TERM "$pid"
  wait "$pid"
}

start_service "$STATE_DIR"

rpc_response="$(curl --silent --show-error --max-time 5 \
  -H 'content-type: application/json' \
  --data-binary '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
  "http://127.0.0.1:$GATEWAY_PORT/rpc")"
[[ "$rpc_response" == *"\"result\":\"$CHAIN_ID_HEX\""* ]] || {
  printf 'The %s RPC gateway returned the wrong Chain ID.\n' "$MODE" >&2
  exit 1
}

ARITHMOS_RPC_URL="http://127.0.0.1:$GATEWAY_PORT/rpc" \
ARITHMOS_EXPECTED_CHAIN_ID="$CHAIN_ID_DECIMAL" \
  node --input-type=module <<'NODE'
import { createArithmosRpcClient } from "./devnet/product-rpc-client.mjs";
const client = createArithmosRpcClient({
  rpcUrl: process.env.ARITHMOS_RPC_URL,
  expectedChainId: Number(process.env.ARITHMOS_EXPECTED_CHAIN_ID),
});
const chainId = await client.assertNetwork();
const networkId = await client.request("net_version");
const blockNumber = await client.request("eth_blockNumber");
if (Number(networkId) !== Number(process.env.ARITHMOS_EXPECTED_CHAIN_ID)) {
  throw new Error("The local network ID does not match the configured identity.");
}
if (BigInt(blockNumber) < 1n) throw new Error("The local network has not produced a block.");
process.stdout.write(`Read-only product client verified ${chainId}, network ${networkId}, at block ${blockNumber}.\n`);
NODE

first_block="$(curl --silent --show-error --max-time 3 "http://127.0.0.1:$GATEWAY_PORT/rpc/healthz" |
  node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.stdout.write(JSON.parse(s).blockNumber??""))')"
sleep 12
next_block="$(curl --silent --show-error --max-time 3 "http://127.0.0.1:$GATEWAY_PORT/rpc/healthz" |
  node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.stdout.write(JSON.parse(s).blockNumber??""))')"
node -e 'if (!process.argv[1] || !process.argv[2] || BigInt(process.argv[2]) - BigInt(process.argv[1]) < 2n) process.exit(1)' \
  "$first_block" "$next_block" || {
    printf 'The %s block height did not advance continuously during the RPC test.\n' "$MODE" >&2
    exit 1
  }

blocked_tx="$(curl --silent --show-error --max-time 5 \
  -H 'content-type: application/json' \
  --data-binary '{"jsonrpc":"2.0","id":2,"method":"eth_sendRawTransaction","params":["0xdeadbeef"]}' \
  "http://127.0.0.1:$GATEWAY_PORT/rpc")"
[[ "$blocked_tx" == *'"message":"Method not allowed"'* ]] || {
  printf 'The %s RPC gateway did not block transaction submission.\n' "$MODE" >&2
  exit 1
}

stop_service
ARITHMOS_CHECKPOINT_ROOT="$CHECKPOINT_ROOT" \
  node "$SNAPSHOT_WORKER" status "$MODE" | grep -qx available

start_service "$RECOVERY_STATE_DIR"
stop_service
ARITHMOS_CHECKPOINT_ROOT="$CHECKPOINT_ROOT" \
  node "$SNAPSHOT_WORKER" status "$MODE" | grep -qx available

printf 'Local %s passed validator, RPC, transaction-denial, checkpoint, and restore checks.\n' "$MODE"
