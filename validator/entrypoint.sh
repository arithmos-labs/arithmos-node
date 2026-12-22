#!/usr/bin/env bash
set -euo pipefail

die() {
  printf 'Arithmos validator startup blocked: %s\n' "$*" >&2
  exit 78
}

derive_validator_address() {
  local output address
  output="$("$BESU_BIN" public-key export-address \
    --node-private-key-file="$NODE_KEY_FILE" 2>/dev/null)" || return 1
  address="$(printf '%s\n' "$output" | grep -Eo '0x[[:xdigit:]]{40}' | tail -n 1)" || return 1
  printf '%s' "$address"
}

VOLUME_DIR="${ARITHMOS_VOLUME_DIR:-/var/lib/arithmos}"
GENESIS_FILE="${ARITHMOS_GENESIS_FILE:-$VOLUME_DIR/genesis.json}"
GENESIS_SEED_FILE="${ARITHMOS_GENESIS_SEED_FILE:-/opt/arithmos/mainnet-genesis.json}"
NODE_KEY_FILE="${ARITHMOS_NODE_KEY_FILE:-$VOLUME_DIR/key}"
DATA_DIR="${ARITHMOS_DATA_DIR:-$VOLUME_DIR/data}"
PROC_MOUNTS="${ARITHMOS_PROC_MOUNTS:-/proc/mounts}"
EXPECTED_CHAIN_ID=7777002
BESU_BIN="${BESU_BIN:-/opt/besu/bin/besu}"
ACTION="${ARITHMOS_ACTION:-run}"

[[ -d "$VOLUME_DIR" ]] || die "persistent volume directory is missing."
[[ -r "$PROC_MOUNTS" ]] || die "mount table is unavailable; persistence cannot be checked."
awk -v mount="$VOLUME_DIR" '$2 == mount { found=1 } END { exit !found }' "$PROC_MOUNTS" ||
  die "$VOLUME_DIR is not a mounted persistent volume."
case "$GENESIS_FILE" in "$VOLUME_DIR"/*) ;; *) die "genesis file must be inside the persistent volume." ;; esac
case "$NODE_KEY_FILE" in "$VOLUME_DIR"/*) ;; *) die "validator key must be inside the persistent volume." ;; esac
case "$DATA_DIR" in "$VOLUME_DIR"/*) ;; *) die "Besu data directory must be inside the persistent volume." ;; esac

[[ -x "$BESU_BIN" ]] || command -v "$BESU_BIN" >/dev/null 2>&1 ||
  die "Besu executable is unavailable."

if [[ "$ACTION" == "keygen" ]]; then
  if [[ -L "$NODE_KEY_FILE" ]]; then
    die "validator key path must not be a symlink."
  fi
  if [[ ! -e "$NODE_KEY_FILE" ]]; then
    keygen_dir="$(mktemp -d "$VOLUME_DIR/.arithmos-keygen.XXXXXX")" ||
      die "could not create a temporary directory on the persistent volume."
    trap 'rm -rf "$keygen_dir"' EXIT
    cat > "$keygen_dir/keygen-config.json" <<'JSON'
{
  "genesis": {
    "config": {
      "chainId": 7777002,
      "berlinBlock": 0,
      "qbft": {
        "blockperiodseconds": 2,
        "emptyblockperiodseconds": 2,
        "epochlength": 30000,
        "requesttimeoutseconds": 4
      }
    },
    "nonce": "0x0",
    "timestamp": "0x0",
    "gasLimit": "0x1c9c380",
    "difficulty": "0x1",
    "mixHash": "0x63746963616c2062797a616e74696e65206661756c7420746f6c6572616e6365",
    "coinbase": "0x0000000000000000000000000000000000000000",
    "alloc": {}
  },
  "blockchain": {
    "nodes": {
      "generate": true,
      "count": 1
    }
  }
}
JSON
    "$BESU_BIN" operator generate-blockchain-config \
      --config-file="$keygen_dir/keygen-config.json" \
      --to="$keygen_dir/generated" \
      --private-key-file-name=key >/dev/null 2>&1 ||
      die "Besu could not generate the validator key."
    mapfile -t generated_keys < <(
      find "$keygen_dir/generated/keys" -mindepth 2 -maxdepth 2 -type f -name key | sort
    )
    [[ ${#generated_keys[@]} -eq 1 && -s "${generated_keys[0]}" ]] ||
      die "Besu did not generate exactly one validator key."
    install -m 0600 "${generated_keys[0]}" "$keygen_dir/validator-key"
    [[ ! -e "$NODE_KEY_FILE" ]] || die "validator key appeared during key generation; refusing to overwrite it."
    mv "$keygen_dir/validator-key" "$NODE_KEY_FILE"
  fi
  [[ -f "$NODE_KEY_FILE" && ! -L "$NODE_KEY_FILE" ]] ||
    die "validator key must be a regular file on the persistent volume."
  chmod 0600 "$NODE_KEY_FILE"
  actual_validator_address="$(derive_validator_address)" ||
    die "Besu could not derive a public validator address from the key."
  [[ "$actual_validator_address" =~ ^0x[[:xdigit:]]{40}$ ]] ||
    die "Besu could not derive a valid public validator address from the key."
  touch "$VOLUME_DIR/.keygen-ready"
  chmod 0600 "$VOLUME_DIR/.keygen-ready"
  printf 'Validator key stored in its persistent volume. Public address: %s\n' \
    "${actual_validator_address,,}"
  printf 'Key generation only: this service is idle and is not running a validator.\n'
  if [[ "${ARITHMOS_KEYGEN_STAY_ALIVE:-true}" == "true" ]]; then
    while sleep 3600; do :; done
  fi
  exit 0
elif [[ "$ACTION" != "run" ]]; then
  die "ARITHMOS_ACTION must be either keygen or run."
fi

rm -f "$VOLUME_DIR/.keygen-ready"
if [[ ! -e "$GENESIS_FILE" ]]; then
  [[ -f "$GENESIS_SEED_FILE" && ! -L "$GENESIS_SEED_FILE" ]] ||
    die "production genesis is absent from the volume and no approved image seed is available."
  install -m 0644 "$GENESIS_SEED_FILE" "$GENESIS_FILE"
fi
[[ -f "$GENESIS_FILE" && ! -L "$GENESIS_FILE" ]] ||
  die "production genesis must be a regular file on the persistent volume."
[[ -n "${ARITHMOS_GENESIS_SHA256:-}" && "$ARITHMOS_GENESIS_SHA256" =~ ^[a-fA-F0-9]{64}$ ]] ||
  die "ARITHMOS_GENESIS_SHA256 must contain the approved genesis checksum."
actual_genesis_sha="$(sha256sum "$GENESIS_FILE" | awk '{print $1}')"
# Scheduled network upgrade: when the approved checksum names the genesis shipped in this image
# (for example new block-reward transitions), replace the copy on the volume and keep a backup.
# Besu still refuses to start if the genesis block itself no longer matches the stored chain.
if [[ "${actual_genesis_sha,,}" != "${ARITHMOS_GENESIS_SHA256,,}" && -f "$GENESIS_SEED_FILE" && ! -L "$GENESIS_SEED_FILE" ]]; then
  seed_genesis_sha="$(sha256sum "$GENESIS_SEED_FILE" | awk '{print $1}')"
  if [[ "${seed_genesis_sha,,}" == "${ARITHMOS_GENESIS_SHA256,,}" ]]; then
    install -m 0644 "$GENESIS_FILE" "$GENESIS_FILE.$actual_genesis_sha.bak"
    install -m 0644 "$GENESIS_SEED_FILE" "$GENESIS_FILE"
    printf 'Upgraded the volume genesis from %s to the approved %s.\n' "$actual_genesis_sha" "$seed_genesis_sha"
    actual_genesis_sha="$seed_genesis_sha"
  fi
fi
[[ "${actual_genesis_sha,,}" == "${ARITHMOS_GENESIS_SHA256,,}" ]] ||
  die "genesis checksum does not match ARITHMOS_GENESIS_SHA256."
grep -Eq '"chainId"[[:space:]]*:[[:space:]]*7777002([[:space:]]*[,}])' "$GENESIS_FILE" ||
  die "genesis Chain ID must be 7777002."
grep -Eq '"qbft"[[:space:]]*:' "$GENESIS_FILE" ||
  die "genesis must define QBFT consensus."

[[ -f "$NODE_KEY_FILE" && ! -L "$NODE_KEY_FILE" ]] ||
  die "validator key must be a regular file on the persistent volume."
chmod 0600 "$NODE_KEY_FILE"
[[ -n "${ARITHMOS_VALIDATOR_ADDRESS:-}" &&
  "$ARITHMOS_VALIDATOR_ADDRESS" =~ ^0x[[:xdigit:]]{40}$ ]] ||
  die "ARITHMOS_VALIDATOR_ADDRESS must be the expected public validator address."
actual_validator_address="$(derive_validator_address)" ||
  die "Besu could not derive a public validator address from the key."
[[ "${actual_validator_address,,}" == "${ARITHMOS_VALIDATOR_ADDRESS,,}" ]] ||
  die "validator key does not match ARITHMOS_VALIDATOR_ADDRESS."

# Post-quantum (ML-DSA-65) seal key. It is a 32-byte seed created once on the persistent volume and
# never printed or copied; Besu builds that support post-quantum QBFT seals read it through
# ARITHMOS_PQ_KEY_FILE, log the public key for pqvalidatorkeys and write it to <key file>.pub.
# Upstream Besu ignores the variable. Set ARITHMOS_PQ_KEY=off to leave the key out.
PQ_KEY_FILE="${ARITHMOS_PQ_KEY_FILE:-$VOLUME_DIR/key.mldsa65}"
if [[ "${ARITHMOS_PQ_KEY:-on}" != "off" ]]; then
  case "$PQ_KEY_FILE" in "$VOLUME_DIR"/*) ;; *) die "ML-DSA-65 key must be inside the persistent volume." ;; esac
  [[ ! -L "$PQ_KEY_FILE" ]] || die "ML-DSA-65 key path must not be a symlink."
  if [[ ! -e "$PQ_KEY_FILE" ]]; then
    pq_tmp="$(mktemp "$VOLUME_DIR/.key.mldsa65.XXXXXX")" ||
      die "could not create a temporary ML-DSA-65 key file on the persistent volume."
    chmod 0600 "$pq_tmp"
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$pq_tmp" ||
      die "could not create the ML-DSA-65 key."
    printf '\n' >> "$pq_tmp"
    [[ ! -e "$PQ_KEY_FILE" ]] || die "ML-DSA-65 key appeared during key generation; refusing to overwrite it."
    mv "$pq_tmp" "$PQ_KEY_FILE"
    printf 'Created the ML-DSA-65 seal key on the persistent volume.\n'
  fi
  [[ -f "$PQ_KEY_FILE" ]] && grep -Eq '^(0x)?[[:xdigit:]]{64}$' "$PQ_KEY_FILE" ||
    die "ML-DSA-65 key must be a 32-byte hex seed on the persistent volume."
  chmod 0600 "$PQ_KEY_FILE"
  export ARITHMOS_PQ_KEY_FILE="$PQ_KEY_FILE"
fi

P2P_HOST="${ARITHMOS_P2P_HOST:-}"
BOOTNODES="${ARITHMOS_BOOTNODES:-}"
P2P_PORT="${ARITHMOS_P2P_PORT:-30303}"
RPC_PORT="${ARITHMOS_RPC_PORT:-18545}"
[[ -n "$P2P_HOST" ]] || die "ARITHMOS_P2P_HOST must be reachable by the other validators."
[[ "$P2P_PORT" =~ ^[0-9]+$ ]] && (( P2P_PORT > 0 && P2P_PORT <= 65535 )) ||
  die "ARITHMOS_P2P_PORT must be between 1 and 65535."
[[ "$RPC_PORT" =~ ^[0-9]+$ ]] && (( RPC_PORT > 0 && RPC_PORT <= 65535 )) ||
  die "ARITHMOS_RPC_PORT must be between 1 and 65535."
[[ -n "$BOOTNODES" ]] || die "ARITHMOS_BOOTNODES must identify reachable peers."
[[ ! "$BOOTNODES" =~ [[:space:]] ]] || die "ARITHMOS_BOOTNODES must not contain whitespace."

mkdir -p "$DATA_DIR"
[[ -w "$DATA_DIR" ]] || die "validator data directory is not writable."
printf 'Starting Arithmos validator %s with Chain ID %s.\n' \
  "${ARITHMOS_VALIDATOR_ADDRESS,,}" "$EXPECTED_CHAIN_ID"

args=(
  "--data-path=$DATA_DIR"
  "--node-private-key-file=$NODE_KEY_FILE"
  "--genesis-file=$GENESIS_FILE"
  "--network-id=$EXPECTED_CHAIN_ID"
  "--nat-method=NONE"
  "--p2p-interface=0.0.0.0"
  "--p2p-host=$P2P_HOST"
  "--p2p-port=$P2P_PORT"
  "--bootnodes=$BOOTNODES"
  "--Xdns-enabled=true"
  "--Xdns-update-enabled=true"
  "--rpc-http-enabled"
  "--rpc-http-host=0.0.0.0"
  "--rpc-http-port=$RPC_PORT"
  "--rpc-http-api=ETH,NET,WEB3"
  "--host-allowlist=*"
  "--logging=INFO"
)

exec "$BESU_BIN" "${args[@]}"
