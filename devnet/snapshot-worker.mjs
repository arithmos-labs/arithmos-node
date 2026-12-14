import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NETWORK_IDENTITIES = Object.freeze({
  testnet: Object.freeze({
    name: "arithmos-testnet",
    displayName: "Arithmos Testnet",
    chainId: 7777001,
  }),
  "mainnet-local": Object.freeze({
    name: "arithmos-mainnet-local",
    displayName: "Arithmos Mainnet Candidate",
    chainId: 7777002,
  }),
});

async function sha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function identityFor(networkMode) {
  const identity = NETWORK_IDENTITIES[networkMode];
  if (!identity) throw new Error("Unsupported Arithmos checkpoint network.");
  return identity;
}

export function createFileCheckpointStore({ root, networkMode }) {
  const identity = identityFor(networkMode);
  const networkDir = path.resolve(root, identity.name);
  const manifestPath = path.join(networkDir, "latest.json");

  async function statIfPresent(filePath) {
    try {
      return await lstat(filePath);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  async function readVerifiedManifest() {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (
      manifest.version !== 1 ||
      manifest.network !== identity.name ||
      manifest.chainId !== identity.chainId ||
      typeof manifest.snapshot !== "string" ||
      !/^snapshot-[0-9a-f-]{36}\.tar\.gz$/.test(manifest.snapshot) ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256)
    ) {
      throw new Error("Checkpoint metadata does not match the selected network.");
    }
    const snapshotPath = path.join(networkDir, manifest.snapshot);
    const snapshotStat = await lstat(snapshotPath);
    if (!snapshotStat.isFile() || snapshotStat.isSymbolicLink() || snapshotStat.size === 0) {
      throw new Error("Checkpoint archive is not a non-empty regular file.");
    }
    if (await sha256(snapshotPath) !== manifest.sha256) {
      throw new Error("Checkpoint checksum verification failed.");
    }
    return { ...manifest, snapshotPath };
  }

  return {
    async status() {
      const metadata = await statIfPresent(manifestPath);
      if (!metadata) return "missing";
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error("Checkpoint metadata is unsafe.");
      }
      await readVerifiedManifest();
      return "available";
    },

    async upload(sourcePath) {
      const source = await lstat(sourcePath);
      if (!source.isFile() || source.isSymbolicLink() || source.size === 0) {
        throw new Error("Checkpoint source must be a non-empty regular file.");
      }
      const digest = await sha256(sourcePath);
      await mkdir(networkDir, { recursive: true, mode: 0o700 });
      await chmod(networkDir, 0o700);

      const generation = randomUUID();
      const snapshotName = `snapshot-${generation}.tar.gz`;
      const snapshotPath = path.join(networkDir, snapshotName);
      const archiveTemp = path.join(networkDir, `.snapshot-${generation}.tmp`);
      const manifestTemp = path.join(networkDir, `.manifest-${randomUUID()}.tmp`);
      try {
        await copyFile(sourcePath, archiveTemp);
        await chmod(archiveTemp, 0o600);
        await rename(archiveTemp, snapshotPath);

        const manifest = {
          version: 1,
          network: identity.name,
          chainId: identity.chainId,
          snapshot: snapshotName,
          sha256: digest,
        };
        await writeFile(manifestTemp, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
        await rename(manifestTemp, manifestPath);
        await chmod(manifestPath, 0o600);
        await readVerifiedManifest();
        const entries = await readdir(networkDir);
        await Promise.all(entries
          .filter((entry) => entry.startsWith("snapshot-") && entry.endsWith(".tar.gz") && entry !== snapshotName)
          .map((entry) => rm(path.join(networkDir, entry), { force: true })));
      } finally {
        await Promise.all([
          rm(archiveTemp, { force: true }),
          rm(manifestTemp, { force: true }),
        ]);
      }
    },

    async download(destinationPath) {
      if (await this.status() !== "available") {
        throw new Error("No verified checkpoint is available.");
      }
      const manifest = await readVerifiedManifest();
      const destination = path.resolve(destinationPath);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(manifest.snapshotPath, destination);
      await chmod(destination, 0o600);
      if (await sha256(destination) !== manifest.sha256) {
        await rm(destination, { force: true });
        throw new Error("Downloaded checkpoint checksum verification failed.");
      }
      return destination;
    },
  };
}

async function main() {
  const [command, networkMode, filePath] = process.argv.slice(2);
  const root = process.env.ARITHMOS_CHECKPOINT_ROOT ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../private-checkpoints");
  const store = createFileCheckpointStore({ root, networkMode });

  if (command === "status") {
    process.stdout.write(`${await store.status()}\n`);
    return;
  }
  if (command === "upload" && filePath) {
    await store.upload(filePath);
    process.stdout.write("Checkpoint stored privately.\n");
    return;
  }
  if (command === "download" && filePath) {
    await store.download(filePath);
    process.stdout.write("Checkpoint checksum verified.\n");
    return;
  }
  throw new Error("Usage: snapshot-worker {status|upload|download} <testnet|mainnet-local> [file]");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("Checkpoint operation failed; network startup remains blocked.\n");
    process.exitCode = 1;
  });
}
