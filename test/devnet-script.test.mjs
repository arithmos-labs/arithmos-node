import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const script = new URL("../scripts/devnet.sh", import.meta.url);

test("testnet start refuses to create a replacement genesis without a checkpoint", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "arithmos-testnet-guard-"));
  try {
    await assert.rejects(
      execFileAsync("bash", [script.pathname, "start"], {
        env: {
          ...process.env,
          ARITHMOS_NETWORK: "testnet",
          ARITHMOS_DEVNET_STATE_DIR: stateDir,
          BESU_BIN: "besu-intentionally-unavailable",
        },
      }),
      (error) => {
        assert.match(error.stderr, /No verified testnet state is available/);
        return true;
      },
    );
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("testnet genesis generation is disabled even with the local-test flag", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "arithmos-testnet-generate-"));
  try {
    await assert.rejects(
      execFileAsync("bash", [script.pathname, "generate"], {
        env: {
          ...process.env,
          ARITHMOS_NETWORK: "testnet",
          ARITHMOS_DEVNET_STATE_DIR: stateDir,
          ARITHMOS_MAINNET_LOCAL_TEST: "true",
          BESU_BIN: "besu-intentionally-unavailable",
        },
      }),
      (error) => {
        assert.match(error.stderr, /requires explicit local-test authorization/);
        return true;
      },
    );
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("testnet refuses fresh genesis unless both approvals are explicit", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "arithmos-testnet-single-approval-"));
  try {
    await assert.rejects(
      execFileAsync("bash", [script.pathname, "generate"], {
        env: {
          ...process.env,
          ARITHMOS_NETWORK: "testnet",
          ARITHMOS_DEVNET_STATE_DIR: stateDir,
          ARITHMOS_TESTNET_NEW_GENESIS_APPROVED: "true",
          BESU_BIN: "besu-intentionally-unavailable",
        },
      }),
      (error) => {
        assert.match(error.stderr, /requires explicit local-test authorization/);
        return true;
      },
    );
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
