import { defineConfig } from "tsup";
import { version } from "./package.json";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm", "cjs", "iife"],
  target: "es2019",
  minify: true,
  dts: true,
  clean: true,
  // The version every beacon reports; read from package.json so a release
  // cannot ship with a stale number.
  define: { __SDK_VERSION__: JSON.stringify(version) },
  outExtension({ format }) {
    if (format === "esm") return { js: ".mjs" };
    if (format === "cjs") return { js: ".cjs" };
    return { js: ".js" };
  },
});
