import { fileURLToPath } from "node:url";
import {
  buildEmbedderServer,
  createTransformersEngine,
  PINNED_MODEL_COMMIT_SHA,
} from "./server.js";

export * from "./server.js";

async function main() {
  const host = process.env.EMBEDDER_HOST ?? "127.0.0.1";
  const port = Number(process.env.EMBEDDER_PORT ?? 8080);
  const cacheDir = process.env.EMBEDDER_CACHE_DIR;
  const allowRemote = process.env.EMBEDDER_ALLOW_DOWNLOAD === "true";

  const engine = await createTransformersEngine({
    commitSha: process.env.EMBEDDER_MODEL_COMMIT_SHA ?? PINNED_MODEL_COMMIT_SHA,
    ...(cacheDir ? { cacheDir } : {}),
    allowLocalFilesOnly: !allowRemote,
  });
  const app = buildEmbedderServer({
    engine,
    maxConcurrency: Number(process.env.EMBEDDER_MAX_CONCURRENCY ?? 4),
    maxQueue: Number(process.env.EMBEDDER_MAX_QUEUE ?? 32),
    requestTimeoutMs: Number(process.env.EMBEDDER_TIMEOUT_MS ?? 3000),
  });

  const shutdown = async () => {
    await app.close();
    await engine.close?.();
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host, port });
  console.log(
    `Veyra local embedder listening on http://${host}:${port} (model=${engine.modelRevision}, dims=${engine.dimensions}, localOnly=${!allowRemote})`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
