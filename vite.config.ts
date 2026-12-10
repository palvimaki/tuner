import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};
const buildTime = new Date().toISOString();

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_TIME__: JSON.stringify(buildTime),
  },
  worker: {
    format: "es",
  },
  build: {
    manifest: true,
    rollupOptions: {
      input: {
        main: new URL("./index.html", import.meta.url).pathname,
        app: new URL("./app/index.html", import.meta.url).pathname,
      },
    },
  },
});
