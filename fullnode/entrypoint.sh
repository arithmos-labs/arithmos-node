#!/usr/bin/env bash
# Arithmos public full node: follows and verifies the chain, never proposes blocks.
set -euo pipefail

die() {
  printf 'Arithmos full node startup blocked: %s\n' "$*" >&2
  exit 78
}

VOLUME_DIR="${ARITHMOS_VOLUME_DIR:-/var/lib/arithmos}"
DATA_DIR="${ARITHMOS_DATA_DIR:-$VOLUME_DIR/data}"
GENESIS_FILE="${ARITHMOS_GENESIS_FILE:-/opt/arithmos/mainnet-genesis.json}"
EXPECTED_GENESIS_SHA256="${ARITHMOS_GENESIS_SHA256:-a1a1da5ca34be19bc8f5492945cd56d2c1c89e1726844d05daf7c3b3f17952d0}"
PROC_MOUNTS="${ARITHMOS_PROC_MOUNTS:-/proc/mounts}"
EXPECTED_CHAIN_ID=7777002
BESU_BIN="${BESU_BIN:-/opt/besu/bin/besu}"
P2P_HOST="${ARITHMOS_P2P_HOST:-}"
P2P_PORT="${ARITHMOS_P2P_PORT:-30303}"
RPC_PORT="${ARITHMOS_RPC_PORT:-18545}"
PUBLIC_BOOTNODE="enode://efbdfb884671f92ca631724473eb25618aa33a6d2e1b7832ffbe3d67dfff9e8d5c7a0b6425e669d577844e3bd337d6bfe855067ec52b4ed04f1bfafc1c799040@node.arithmos.fun:50598"
STATIC_NODES="${ARITHMOS_STATIC_NODES:-$PUBLIC_BOOTNODE}"
RPC_APIS="${ARITHMOS_RPC_APIS:-ETH,NET,WEB3}"
[[ "$RPC_APIS" =~ ^[A-Z0-9]+(,[A-Z0-9]+)*$ ]] || { echo "ARITHMOS_RPC_APIS must be a comma-separated list such as ETH,NET,WEB3." >&2; exit 78; }
MAX_PEERS="${ARITHMOS_MAX_PEERS:-60}"

[[ -d "$VOLUME_DIR" ]] || die "persistent volume directory is missing."
[[ -r "$PROC_MOUNTS" ]] || die "mount table is unavailable; persistence cannot be checked."
awk -v mount="$VOLUME_DIR" '$2 == mount { found=1 } END { exit !found }' "$PROC_MOUNTS" ||
  die "$VOLUME_DIR is not a mounted persistent volume."
case "$DATA_DIR" in "$VOLUME_DIR"/*) ;; *) die "Besu data directory must be inside the persistent volume." ;; esac
[[ -x "$BESU_BIN" ]] || command -v "$BESU_BIN" >/dev/null 2>&1 || die "Besu executable is unavailable."

[[ -r "$GENESIS_FILE" ]] || die "genesis file is missing."
actual_sha="$(sha256sum "$GENESIS_FILE" | cut -d' ' -f1)"
[[ "$actual_sha" == "$EXPECTED_GENESIS_SHA256" ]] || die "genesis checksum does not match the approved mainnet genesis."
grep -q '"chainId"[[:space:]]*:[[:space:]]*7777002' "$GENESIS_FILE" || die "genesis does not use Chain ID 7777002."

[[ "$P2P_PORT" =~ ^[0-9]+$ ]] && (( P2P_PORT > 0 && P2P_PORT <= 65535 )) || die "ARITHMOS_P2P_PORT must be between 1 and 65535."
[[ "$RPC_PORT" =~ ^[0-9]+$ ]] && (( RPC_PORT > 0 && RPC_PORT <= 65535 )) || die "ARITHMOS_RPC_PORT must be between 1 and 65535."
[[ "$MAX_PEERS" =~ ^[0-9]+$ ]] && (( MAX_PEERS >= 2 && MAX_PEERS <= 500 )) || die "ARITHMOS_MAX_PEERS must be between 2 and 500."
[[ -n "$STATIC_NODES" ]] || die "ARITHMOS_STATIC_NODES must list at least one enode to sync from."
[[ ! "$STATIC_NODES" =~ [[:space:]] ]] || die "ARITHMOS_STATIC_NODES must not contain whitespace."

mkdir -p "$DATA_DIR"
[[ -w "$DATA_DIR" ]] || die "full node data directory is not writable."

# Static peers: comma-separated enode URLs -> JSON array.
static_file="$DATA_DIR/static-nodes.json"
{
  printf '['
  first=1
  IFS=',' read -r -a enodes <<< "$STATIC_NODES"
  for enode in "${enodes[@]}"; do
    [[ "$enode" =~ ^enode://[[:xdigit:]]{128}@[^:@/]+:[0-9]+$ ]] || die "invalid enode in ARITHMOS_STATIC_NODES."
    (( first )) || printf ','
    printf '"%s"' "$enode"
    first=0
  done
  printf ']\n'
} > "$static_file"

printf 'Starting Arithmos full node (no block production) on Chain ID %s.\n' "$EXPECTED_CHAIN_ID"

args=(
  "--data-path=$DATA_DIR"
  "--genesis-file=$GENESIS_FILE"
  "--network-id=$EXPECTED_CHAIN_ID"
  "--sync-mode=FULL"
  "--sync-min-peers=1"
  "--nat-method=NONE"
  "--p2p-interface=0.0.0.0"
  "--p2p-port=$P2P_PORT"
  "--max-peers=$MAX_PEERS"
  "--static-nodes-file=$static_file"
  "--Xdns-enabled=true"
  "--Xdns-update-enabled=true"
  "--rpc-http-enabled"
  "--rpc-http-host=0.0.0.0"
  "--rpc-http-port=$RPC_PORT"
  "--rpc-http-api=$RPC_APIS"
  "--host-allowlist=*"
  "--logging=INFO"
)

# Advertised address is optional: behind a TCP proxy, peers dial the published enode instead.
[[ -z "$P2P_HOST" ]] || args+=("--p2p-host=$P2P_HOST")

exec "$BESU_BIN" "${args[@]}"
