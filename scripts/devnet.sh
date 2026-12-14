#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BESU_BIN="${BESU_BIN:-besu}"
NODE_COUNT=4
NETWORK="${ARITHMOS_NETWORK:-testnet}"

case "$NETWORK" in
  testnet)
    CONFIG_FILE="$ROOT_DIR/devnet/qbft-config.json"
    DEFAULT_STATE_DIR="$ROOT_DIR/generated/arithmos-testnet"
    CHAIN_ID=7777001
    RPC_PORT_BASE=18545
    P2P_PORT_BASE=30303
    ;;
  mainnet-local)
    CONFIG_FILE="$ROOT_DIR/devnet/qbft-mainnet-local.json"
    DEFAULT_STATE_DIR="$ROOT_DIR/generated/arithmos-mainnet-local"
    CHAIN_ID=7777002
    RPC_PORT_BASE=28545
    P2P_PORT_BASE=31303
    ;;
  *)
    printf 'Error: unsupported network mode: %s\n' "$NETWORK" >&2
    exit 2
    ;;
esac

STATE_DIR="${ARITHMOS_DEVNET_STATE_DIR:-$DEFAULT_STATE_DIR}"
OWNER_FILE="$STATE_DIR/.arithmos-network-owner"
declare -a STARTED_PIDS=()
STARTUP_IN_PROGRESS=false
STARTUP_COMPLETE=false

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

require_besu() {
  command -v "$BESU_BIN" >/dev/null 2>&1 || die "Besu was not found. Install a compatible Besu client first."
}

fresh_genesis_allowed() {
  [[ "$NETWORK" == "mainnet-local" && "${ARITHMOS_MAINNET_LOCAL_TEST:-}" == "true" ]] ||
    [[ "$NETWORK" == "testnet" &&
      "${ARITHMOS_TESTNET_NEW_GENESIS_APPROVED:-}" == "true" &&
      "${ARITHMOS_TESTNET_STATE_LOSS_ACKNOWLEDGED:-}" == "true" ]]
}

rpc_call() {
  local node="$1"
  local method="$2"
  local params="${3:-[]}"
  local port=$((RPC_PORT_BASE + node - 1))
  curl --silent --show-error --fail --max-time 4 \
    -H 'content-type: application/json' \
    --data-binary "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}" \
    "http://127.0.0.1:$port"
}

rpc_result() {
  node -e '
    const fs = require("node:fs");
    const body = fs.readFileSync(0, "utf8").trim();
    if (!body) {
      console.error("RPC returned an empty response.");
      process.exit(1);
    }
    let response;
    try {
      response = JSON.parse(body);
    } catch {
      console.error("RPC returned invalid JSON.");
      process.exit(1);
    }
    if (response.error) {
      console.error(JSON.stringify(response.error));
      process.exit(1);
    }
    if (response.result === undefined) process.exit(1);
    process.stdout.write(typeof response.result === "string"
      ? response.result
      : JSON.stringify(response.result));
  '
}

generate() {
  fresh_genesis_allowed ||
    die "Fresh genesis generation requires explicit local-test authorization and, for testnet, acknowledged state loss."
  require_besu
  [[ -f "$CONFIG_FILE" ]] || die "Missing local QBFT configuration: $CONFIG_FILE"
  if [[ -d "$STATE_DIR" ]] && find "$STATE_DIR" -mindepth 1 -print -quit | grep -q .; then
    die "State already exists at $STATE_DIR; refusing to replace it."
  fi

  install -d -m 700 "$STATE_DIR"
  "$BESU_BIN" operator generate-blockchain-config \
    --config-file="$CONFIG_FILE" \
    --to="$STATE_DIR/networkFiles" \
    --private-key-file-name=key

  mapfile -t key_dirs < <(find "$STATE_DIR/networkFiles/keys" -mindepth 1 -maxdepth 1 -type d | sort)
  [[ ${#key_dirs[@]} -eq "$NODE_COUNT" ]] || die "Besu did not generate exactly four validator keys."

  for index in 1 2 3 4; do
    local node_dir="$STATE_DIR/node-$index/data"
    mkdir -p "$node_dir"
    cp "${key_dirs[$((index - 1))]}/key" "$node_dir/key"
    cp "${key_dirs[$((index - 1))]}/key.pub" "$node_dir/key.pub"
    chmod 700 "$STATE_DIR/node-$index" "$node_dir"
    chmod 600 "$node_dir/key"
    chmod 644 "$node_dir/key.pub"
  done
  chmod 700 "$STATE_DIR/networkFiles/keys"
  printf 'Generated isolated local candidate state for %s under %s\n' "$NETWORK" "$STATE_DIR"
}

process_matches_node() {
  local pid="$1"
  local node="$2"
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline" | grep -Fq -- "$STATE_DIR/node-$node/data"
}

start_node() {
  local node="$1"
  local rpc_port=$((RPC_PORT_BASE + node - 1))
  local p2p_port=$((P2P_PORT_BASE + node - 1))
  local pid_file="$STATE_DIR/node-$node/besu.pid"
  local log_file="$STATE_DIR/node-$node/besu.log"

  if [[ -f "$pid_file" ]]; then
    local old_pid
    old_pid="$(cat "$pid_file")"
    if kill -0 "$old_pid" 2>/dev/null; then
      process_matches_node "$old_pid" "$node" &&
        die "Node $node is already running; refusing to adopt or stop an existing validator."
      die "PID file for node $node points to an unrelated process; inspect $pid_file."
    fi
    rm -f "$pid_file"
  fi

  local -a args=(
    "--data-path=$STATE_DIR/node-$node/data"
    "--node-private-key-file=$STATE_DIR/node-$node/data/key"
    "--genesis-file=$STATE_DIR/networkFiles/genesis.json"
    "--network-id=$CHAIN_ID"
    "--nat-method=NONE"
    "--p2p-host=127.0.0.1"
    "--p2p-interface=127.0.0.1"
    "--p2p-port=$p2p_port"
    "--rpc-http-enabled"
    "--rpc-http-host=127.0.0.1"
    "--rpc-http-port=$rpc_port"
    "--rpc-http-api=ETH,NET,WEB3,QBFT"
    "--host-allowlist=localhost,127.0.0.1"
    "--logging=INFO"
  )

  if [[ "$node" -gt 1 ]]; then
    local node1_public_key
    node1_public_key="$("$BESU_BIN" public-key export \
      --node-private-key-file="$STATE_DIR/node-1/data/key" 2>/dev/null | tail -n 1)"
    [[ "$node1_public_key" =~ ^0x[0-9a-fA-F]{128}$ ]] || die "Could not read the first validator's public key."
    args+=("--bootnodes=enode://${node1_public_key#0x}@127.0.0.1:$P2P_PORT_BASE")
  fi

  nohup "$BESU_BIN" "${args[@]}" >"$log_file" 2>&1 </dev/null &
  local new_pid="$!"
  printf '%s\n' "$new_pid" > "$pid_file"
  STARTED_PIDS+=("$new_pid:$node")
}

stop_started_nodes() {
  local entry pid node pid_file
  for entry in "${STARTED_PIDS[@]}"; do
    IFS=: read -r pid node <<< "$entry"
    pid_file="$STATE_DIR/node-$node/besu.pid"
    if kill -0 "$pid" 2>/dev/null && process_matches_node "$pid" "$node"; then
      kill "$pid" 2>/dev/null || true
    fi
    if [[ -f "$pid_file" ]] && [[ "$(cat "$pid_file")" == "$pid" ]]; then
      rm -f "$pid_file"
    fi
  done
  for entry in "${STARTED_PIDS[@]}"; do
    IFS=: read -r pid _ <<< "$entry"
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
  done
}

cleanup_failed_start() {
  if [[ "$STARTUP_IN_PROGRESS" == "true" && "$STARTUP_COMPLETE" != "true" ]]; then
    stop_started_nodes
  fi
}
trap cleanup_failed_start EXIT

assert_genesis_identity() {
  local genesis="$STATE_DIR/networkFiles/genesis.json"
  [[ -f "$genesis" ]] || die "No genesis exists for $NETWORK; refusing to create a replacement."
  node -e '
    const fs = require("node:fs");
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch { console.error("Genesis file is invalid JSON."); process.exit(1); }
    const chainId = parsed?.config?.chainId ?? parsed?.genesis?.config?.chainId;
    if (chainId !== Number(process.argv[2])) {
      console.error("Genesis Chain ID does not match the selected network.");
      process.exit(1);
    }
  ' "$genesis" "$CHAIN_ID" || die "Genesis identity check failed."
}

check_network() {
  local expected_chain_id
  expected_chain_id="$(printf '0x%x' "$CHAIN_ID")"
  local chain_id network_id block_number peer_count validators

  chain_id="$(rpc_call 1 eth_chainId | rpc_result)" || die "Node 1 RPC is unavailable."
  [[ "$chain_id" == "$expected_chain_id" ]] || die "Expected chain ID $expected_chain_id, received $chain_id."

  network_id="$(rpc_call 1 net_version | rpc_result)" || die "Could not read the network ID."
  [[ "$network_id" == "$CHAIN_ID" ]] || die "Expected network ID $CHAIN_ID, received $network_id."

  block_number="$(rpc_call 1 eth_blockNumber | rpc_result)" || die "Could not read the latest block."
  node -e 'if (BigInt(process.argv[1]) <= 0n) process.exit(1)' "$block_number" ||
    die "The network has not produced a block yet."

  peer_count="$(rpc_call 1 net_peerCount | rpc_result)" || die "Could not read the peer count."
  node -e 'if (BigInt(process.argv[1]) < 3n) process.exit(1)' "$peer_count" ||
    die "Expected all three other validators to be connected; peer count is $peer_count."

  validators="$(rpc_call 1 qbft_getValidatorsByBlockNumber '["latest"]' | rpc_result)" ||
    die "Could not read the QBFT validator set."
  node -e '
    const validators = JSON.parse(process.argv[1]);
    if (!Array.isArray(validators) || validators.length !== 4) process.exit(1);
  ' "$validators" || die "The active QBFT validator set does not contain four validators."

  printf 'Local Arithmos network is producing blocks.\n'
  printf 'All four configured QBFT validators are active in the network.\n'
  printf 'Chain ID: %s\n' "$chain_id"
  printf 'Network ID: %s\n' "$network_id"
  printf 'Block number: %s\n' "$block_number"
  printf 'Connected peers: %s\n' "$peer_count"
  printf 'QBFT validators: %s\n' "$validators"
}

start() {
  if [[ ! -f "$STATE_DIR/networkFiles/genesis.json" ]]; then
    if fresh_genesis_allowed; then
      generate
    else
      die "No verified $NETWORK state is available; refusing to generate a replacement genesis."
    fi
  fi
  assert_genesis_identity
  require_besu
  STARTUP_IN_PROGRESS=true
  for node in 1 2 3 4; do
    start_node "$node"
  done

  for _ in $(seq 1 45); do
    if rpc_call 1 eth_chainId >/dev/null 2>&1; then
      if (check_network >/dev/null 2>&1); then
        local first_block next_block
        first_block="$(rpc_call 1 eth_blockNumber | rpc_result)" || first_block=""
        sleep 6
        next_block="$(rpc_call 1 eth_blockNumber | rpc_result)" || next_block=""
        if node -e '
          try {
            if (!process.argv[1] || !process.argv[2] ||
                BigInt(process.argv[2]) <= BigInt(process.argv[1])) process.exit(1);
          } catch { process.exit(1); }
        ' "$first_block" "$next_block"; then
          if (check_network >/dev/null 2>&1); then
            check_network
            printf 'RPC and P2P are bound to loopback only; no public endpoint was created.\n'
            printf 'network=%s chainId=%s\n' "$NETWORK" "$CHAIN_ID" > "$OWNER_FILE"
            chmod 600 "$OWNER_FILE"
            STARTUP_COMPLETE=true
            STARTUP_IN_PROGRESS=false
            return
          fi
        fi
      fi
    fi
    sleep 1
  done

  printf 'Local network did not become healthy. Recent node logs:\n' >&2
  for node in 1 2 3 4; do
    printf '\n--- node %s ---\n' "$node" >&2
    tail -n 20 "$STATE_DIR/node-$node/besu.log" >&2 || true
  done
  die "Local QBFT network failed health checks; use the stop command before retrying."
}

stop() {
  [[ -d "$STATE_DIR" ]] || return 0
  [[ -f "$OWNER_FILE" ]] || {
    printf 'No validator processes owned by this launcher; refusing to stop existing nodes.\n'
    return 0
  }
  grep -qx "network=$NETWORK chainId=$CHAIN_ID" "$OWNER_FILE" ||
    die "Ownership marker does not match the selected network; refusing to stop nodes."
  local -a stopped=()
  local keep_owner=false
  local entry pid node pid_file
  for node in 1 2 3 4; do
    pid_file="$STATE_DIR/node-$node/besu.pid"
    [[ -f "$pid_file" ]] || continue
    pid="$(cat "$pid_file")"
    if kill -0 "$pid" 2>/dev/null && process_matches_node "$pid" "$node"; then
      kill "$pid"
      stopped+=("$pid:$node")
    elif kill -0 "$pid" 2>/dev/null; then
      printf 'Skipped unrelated PID %s for node %s; inspect %s.\n' "$pid" "$node" "$pid_file" >&2
      keep_owner=true
      continue
    else
      rm -f "$pid_file"
    fi
  done

  for entry in "${stopped[@]:-}"; do
    IFS=: read -r pid node <<< "$entry"
    pid_file="$STATE_DIR/node-$node/besu.pid"
    for _ in $(seq 1 10); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      printf 'Node process %s is still stopping; no forced kill was sent.\n' "$pid" >&2
      keep_owner=true
    elif [[ -f "$pid_file" ]] && [[ "$(cat "$pid_file")" == "$pid" ]]; then
      rm -f "$pid_file"
    fi
  done
  if [[ "$keep_owner" == "false" ]]; then
    rm -f "$OWNER_FILE"
    printf 'Stopped local Arithmos Besu nodes. Generated keys and chain data were kept.\n'
  else
    printf 'Some validator processes need manual inspection; ownership marker was retained.\n' >&2
  fi
}

case "${1:-}" in
  generate) generate ;;
  start) start ;;
  check) check_network ;;
  stop) stop ;;
  *)
    printf 'Usage: bash scripts/devnet.sh {generate|start|check|stop}\n' >&2
    exit 2
    ;;
esac
