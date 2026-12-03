import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { MongoMemoryReplSet } from "mongodb-memory-server";

let workerChild: ChildProcess | null = null;
let replSetInstance: MongoMemoryReplSet | null = null;

async function cleanup() {
  if (workerChild && !workerChild.killed) {
    workerChild.kill("SIGTERM");
    workerChild = null;
  }
  if (replSetInstance) {
    await replSetInstance.stop().catch(() => {});
    replSetInstance = null;
  }
}

process.on("SIGINT", () => void cleanup());
process.on("SIGTERM", () => void cleanup());

async function main() {
  const cachedDir = path.resolve(__dirname, "../node_modules/.cache/mongodb-memory-server");
  const cachedBin = path.join(cachedDir, "mongod-x64-darwin-7.0.24");
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    binary: existsSync(cachedBin)
      ? { systemBinary: cachedBin }
      : { downloadDir: cachedDir },
  });
  replSetInstance = replSet;
  const mongoUri = replSet.getUri();
  process.env.MONGODB_URI = mongoUri;
  process.env.NODE_ENV = process.env.NODE_ENV ?? "development";
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET ?? "dev-access-secret-change-me-please";
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET ?? "dev-refresh-secret-change-me-please";
  process.env.FIELD_ENCRYPTION_KEY = process.env.FIELD_ENCRYPTION_KEY ?? "dev-field-encryption-key-change";
  process.env.FIELD_HMAC_KEY = process.env.FIELD_HMAC_KEY ?? "dev-field-hmac-key-change-me";
  process.env.SEED_DEMO = process.env.SEED_DEMO ?? "true";

  if (process.env.RUN_WORKER === "true") {
    const tsxBin = path.resolve(__dirname, "../node_modules/.bin/tsx");
    workerChild = spawn(tsxBin, ["src/worker.ts"], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, MONGODB_URI: mongoUri },
      stdio: "inherit",
    });
  }

  await import("../src/server.ts");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Failed to start");
  process.exit(1);
});
