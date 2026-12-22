# Arithmos Node

The node software for the Arithmos network: a [Hyperledger Besu](https://github.com/hyperledger/besu) validator image running QBFT consensus, and the restricted public JSON-RPC gateway in front of it.

User Ledger actions are already signed with ML-DSA-87. For consensus, Arithmos builds [Arithmos Besu](https://github.com/arithmos-labs/besu), a fork of Hyperledger Besu that adds ML-DSA-65 (NIST FIPS 204) seals to every QBFT block and signatures to every consensus message, next to ECDSA. [Arithmos Testnet](https://github.com/arithmos-labs/testnet) has required them since block 296,700 and runs on two validators; with the seals on it has [sustained 338.9 TPS and peaked at 700 TPS](https://github.com/arithmos-labs/testnet/blob/main/loadtest/RESULTS.md) on the same block time and gas limit as mainnet. Mainnet still runs ECDSA QBFT and moves to the fork the same way: the validator and full node images here now build from Arithmos Besu with the seals off, so a node runs the chain exactly as before; then a genesis transition turns the seals to `dual` and later to `required`, on the same chain and Chain ID. Anyone running a mainnet full node should move to these images before the `dual` block, which will be announced with its block number. A validator creates its ML-DSA-65 seal key on its own volume (`key.mldsa65`, never printed); `ARITHMOS_PQ_KEY=off` leaves it out. How the seals work: [PQ-SEALS.md](https://github.com/arithmos-labs/besu/blob/pq-seals-v1/docs/arithmos/PQ-SEALS.md).

| | |
| --- | --- |
| Chain ID | `7777002` (`0x76aaea`) |
| Client | Hyperledger Besu `26.11.3` |
| Consensus | QBFT (permissioned validators) |
| Native coin | `ARITHMOS` (`ARITHM`), 18 decimals |
| Public RPC | https://rpc.arithmos.fun |
| Explorer | https://explorer.arithmos.fun |

## Repository layout

```
Dockerfile.validator   Validator image on Arithmos Besu (Besu 26.11.3 plus ML-DSA-65 QBFT seals, off until the genesis turns them on)
Dockerfile.fullnode    Full node image on Arithmos Besu: syncs and verifies the chain, never proposes blocks
Dockerfile.rpc         Public RPC gateway image (Node.js)
validator/             Validator entrypoint: volume, genesis, and key checks before Besu starts; creates the ML-DSA-65 seal key
fullnode/              Full node entrypoint: volume, genesis, and peer checks before Besu starts
rpc-gateway/           Read-only JSON-RPC gateway with per-client rate limits
genesis/               Mainnet genesis (mainnet.json) and chain metadata (chain-info.json)
devnet/                Local four-validator QBFT network for development
scripts/               Devnet and local network test scripts
test/                  Node.js test suite
```

## Validator

The validator image wraps the official Besu image with an entrypoint that refuses to start unless it is safe to do so. It checks that:

- `/var/lib/arithmos` is a mounted persistent volume, so chain data and the node key survive restarts;
- the genesis file matches the approved SHA-256 checksum, uses Chain ID `7777002`, and defines QBFT;
- the node key on the volume belongs to the expected validator address.

Settings, passed as environment variables:

| Variable | Purpose |
| --- | --- |
| `ARITHMOS_ACTION` | `keygen` creates a node key on the volume and prints only its public address; `run` starts the validator |
| `ARITHMOS_GENESIS_SHA256` | SHA-256 of the approved genesis file |
| `ARITHMOS_VALIDATOR_ADDRESS` | Public address of this validator's node key |
| `ARITHMOS_P2P_HOST`, `ARITHMOS_P2P_PORT` | Address other validators use to reach this node |
| `ARITHMOS_BOOTNODES` | Comma-separated enode URLs to connect to, such as the public bootnode |

Each validator needs its own key and its own volume. Private keys are generated inside the volume and are never printed, committed, or baked into an image. Besu's HTTP RPC (port `18545`) stays on the private network; only the gateway is public.

## Full node

A full node downloads and verifies every block but does not take part in consensus or earn rewards. Run one first: a validator candidate must be fully synced before registering at https://validators.arithmos.fun.

Public bootnode:

```
enode://efbdfb884671f92ca631724473eb25618aa33a6d2e1b7832ffbe3d67dfff9e8d5c7a0b6425e669d577844e3bd337d6bfe855067ec52b4ed04f1bfafc1c799040@node.arithmos.fun:50598
```

With Docker:

```
docker build -f Dockerfile.fullnode -t arithmos-fullnode .
docker run -d --name arithmos-fullnode \
  -v arithmos-data:/var/lib/arithmos \
  -p 30303:30303 -p 127.0.0.1:18545:18545 \
  arithmos-fullnode
```

The image ships the mainnet genesis and connects to the public bootnode by default. Optional settings:

| Variable | Purpose |
| --- | --- |
| `ARITHMOS_STATIC_NODES` | Comma-separated enode URLs to sync from (default: the public bootnode) |
| `ARITHMOS_P2P_HOST` | Public host other nodes use to reach this node |
| `ARITHMOS_MAX_PEERS` | Peer limit, 2 to 500 (default 60) |
| `ARITHMOS_RPC_APIS` | JSON-RPC namespaces (default `ETH,NET,WEB3`) |

With Besu directly:

```
besu --genesis-file=genesis/mainnet.json --network-id=7777002 \
  --data-path=/var/lib/arithmos/data --sync-mode=FULL \
  --Xdns-enabled=true --Xdns-update-enabled=true \
  --bootnodes=enode://efbdfb884671f92ca631724473eb25618aa33a6d2e1b7832ffbe3d67dfff9e8d5c7a0b6425e669d577844e3bd337d6bfe855067ec52b4ed04f1bfafc1c799040@node.arithmos.fun:50598 \
  --rpc-http-enabled --rpc-http-api=ETH,NET,WEB3
```

`--Xdns-enabled` lets Besu resolve the bootnode's host name. Keep port `18545` private.

## Becoming a validator

1. Run a full node and wait until it reaches the chain head.
2. Run the validator image with `ARITHMOS_ACTION=keygen` to create a node key on the volume. It prints only the public validator address.
3. Start it with `ARITHMOS_ACTION=run`, using the public bootnode as `ARITHMOS_BOOTNODES`.
4. Register at https://validators.arithmos.fun with your operator wallet. Registration is a signed message, not a transaction.
5. After 7 days connected with at least 95% uptime, the application becomes eligible. The active validators then vote eligible operators into the QBFT set.

Once active, the block reward is paid to the validator address in every block it proposes. There is nothing to claim.

The reward is 1.2683 ARITHM per block in the first year and halves every 15,768,000 blocks (about one year) for 20 years, then stops. About 40 million ARITHM are paid out in total.

## Mainnet genesis

`genesis/mainnet.json` is the genesis file the Arithmos mainnet validators run. Its SHA-256 is:

```
a1a1da5ca34be19bc8f5492945cd56d2c1c89e1726844d05daf7c3b3f17952d0
```

Set that value as `ARITHMOS_GENESIS_SHA256`; the entrypoint refuses to start with any other genesis. A validator whose volume still holds an earlier approved genesis switches to the one in the image when you set this checksum, and keeps the old file as a backup.

## RPC gateway

`rpc-gateway/` serves the public endpoint. It:

- allows read methods only (`eth_call`, `eth_getLogs`, `eth_getBlockByNumber`, and similar; see `PUBLIC_RPC_METHODS` in `rpc-gateway/rpc-gateway.mjs`);
- rejects admin, debug, and validator-management methods;
- keeps transaction submission off unless it is explicitly enabled and approved;
- rate-limits each client (120 requests per minute, burst of 30 by default) and caps upstream concurrency;
- limits `eth_getLogs` ranges to 4,096 blocks and bounds batch sizes.

```
ARITHMOS_RPC_UPSTREAM_URL=http://<validator-private-host>:18545 npm run start:rpc
```

Optional settings: `ARITHMOS_RPC_RATE_LIMIT_PER_MINUTE`, `ARITHMOS_RPC_RATE_LIMIT_BURST`, `ARITHMOS_TRUSTED_PROXY_IPS`, and `ARITHMOS_RPC_ACCESS_KEYS` (comma-separated keys for named server-side clients; a matching `x-arithmos-rpc-key` header skips only the per-client rate limit).

## Local development network

`devnet/` runs a loopback-only, four-validator Besu QBFT network (Chain ID `7777001`), with a separate local mainnet candidate. It needs Besu installed locally.

```
bash scripts/devnet.sh generate
bash scripts/devnet.sh start
bash scripts/devnet.sh check
bash scripts/devnet.sh stop
```

Keys and chain data generated locally go to `generated/` and must never be used for a public network.

## Tests

```
npm test
```

Node.js 22 or newer. The suite covers the RPC gateway, rate limiting, the validator entrypoint checks, and the devnet scripts.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
