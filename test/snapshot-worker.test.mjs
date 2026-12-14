import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFileCheckpointStore } from "../devnet/snapshot-worker.mjs";

test("checkpoint storage is isolated by network and refuses absent state", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "arithmos-checkpoints-"));
  try {
    const testnet = createFileCheckpointStore({ root, networkMode: "testnet" });
    const mainnet = createFileCheckpointStore({ root, networkMode: "mainnet-local" });
    assert.equal(await testnet.status(), "missing");
    assert.equal(await mainnet.status(), "missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkpoint upload and restore verify the archive checksum", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "arithmos-checkpoint-roundtrip-"));
  try {
    const source = path.join(root, "source.tar.gz");
    const restored = path.join(root, "restored.tar.gz");
    await writeFile(source, "synthetic archive bytes for unit testing");

    const store = createFileCheckpointStore({
      root: path.join(root, "private-store"),
      networkMode: "testnet",
    });
    await store.upload(source);
    assert.equal(await store.status(), "available");
    await store.download(restored);
    assert.deepEqual(await readFile(restored), await readFile(source));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkpoint store fails closed when archive bytes no longer match metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "arithmos-checkpoint-tamper-"));
  try {
    const source = path.join(root, "source.tar.gz");
    await writeFile(source, "synthetic archive bytes for unit testing");
    const storeRoot = path.join(root, "private-store");
    const store = createFileCheckpointStore({ root: storeRoot, networkMode: "testnet" });
    await store.upload(source);
    const [archiveName] = (await readdir(path.join(storeRoot, "arithmos-testnet")))
      .filter((name) => name.endsWith(".tar.gz"));
    await writeFile(path.join(storeRoot, "arithmos-testnet", archiveName), "changed");
    await assert.rejects(store.status(), /Checkpoint checksum verification failed/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkpoint metadata cannot be reused across Chain IDs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "arithmos-checkpoint-network-mix-"));
  try {
    const source = path.join(root, "source.tar.gz");
    await writeFile(source, "synthetic archive bytes for unit testing");
    const store = createFileCheckpointStore({ root, networkMode: "testnet" });
    await store.upload(source);
    const mainnetStore = createFileCheckpointStore({ root, networkMode: "mainnet-local" });
    assert.equal(await mainnetStore.status(), "missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
