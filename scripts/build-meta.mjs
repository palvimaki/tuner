import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = process.cwd();
const DIST_DIR = join(ROOT, "dist");
const DIST_ASSETS_DIR = join(DIST_DIR, "assets");
const DIST_SW_PATH = join(DIST_DIR, "sw.js");
const DIST_VERSION_PATH = join(DIST_DIR, "version.json");
const DIST_RELEASE_MANIFEST_PATH = join(DIST_DIR, "release-manifest.json");
const MANIFEST_PATH = join(DIST_DIR, ".vite", "manifest.json");

const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
const appVersion = pkg.version;
const buildTime = new Date().toISOString();

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const mode = process.argv[2] ?? "postbuild";

if (mode === "postbuild") {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  const manifestAssets = Object.values(manifest)
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      return [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])];
    })
    .filter((asset) => typeof asset === "string")
    .map((asset) => `/${asset}`);

  const distAssetFiles = (await readdir(DIST_ASSETS_DIR))
    .filter((file) => !file.startsWith("."))
    .map((file) => `/assets/${file}`);

  const workletPath = distAssetFiles.find(
    (asset) => asset.startsWith("/assets/tuner-processor-") && asset.endsWith(".js"),
  );
  if (!workletPath) {
    throw new Error("Bundled content-hashed tuner-processor worklet asset was not emitted in dist/assets/");
  }

  const workletSource = await readFile(join(DIST_DIR, workletPath.slice(1)), "utf8");
  if (!workletSource.includes("registerProcessor") || !workletSource.includes("tuner-processor")) {
    throw new Error(`Emitted worklet ${workletPath} does not register 'tuner-processor'`);
  }

  const hashedAssets = Array.from(new Set([...manifestAssets, ...distAssetFiles])).sort();

  const shellAssets = [
    "/",
    "/app/",
    "/version.json",
    "/app.webmanifest",
    "/icons/favicon-16.png",
    "/icons/favicon-32.png",
    "/icons/apple-touch-icon.png",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/icons/maskable-512.png",
    ...hashedAssets,
  ];

  const swSource = await readFile(DIST_SW_PATH, "utf8");
  const swBuilt = swSource
    .replace(/__APP_VERSION__/g, appVersion)
    .replace("__SHELL_ASSETS__", JSON.stringify(shellAssets, null, 2));
  await writeFile(DIST_SW_PATH, swBuilt);

  await writeFile(
    DIST_VERSION_PATH,
    JSON.stringify(
      {
        appVersion,
        buildTime,
        worklet: workletPath,
      },
      null,
      2,
    ) + "\n",
  );

  const mainJsPath = manifestAssets.find((asset) => asset.endsWith(".js")) ?? null;
  const artifacts = {};
  const artifactPaths = [
    "/index.html",
    "/app/index.html",
    "/sw.js",
    "/version.json",
    workletPath,
    ...(mainJsPath ? [mainJsPath] : []),
  ];
  for (const relPath of artifactPaths) {
    const bytes = await readFile(join(DIST_DIR, relPath.slice(1)));
    artifacts[relPath] = {
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
    };
  }

  await writeFile(
    DIST_RELEASE_MANIFEST_PATH,
    JSON.stringify(
      {
        appVersion,
        buildTime,
        worklet: workletPath,
        mainJs: mainJsPath,
        artifacts,
      },
      null,
      2,
    ) + "\n",
  );
}
