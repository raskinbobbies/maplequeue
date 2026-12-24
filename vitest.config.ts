import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [
    {
      name: "load-wasm-binary",
      enforce: "pre",
      resolveId(source) {
        if (source === "@resvg/resvg-wasm/index_bg.wasm") {
          return "\0resvg-wasm-bytes";
        }
        return null;
      },
      load(id) {
        if (id === "\0resvg-wasm-bytes") {
          const wasmPath = resolve(
            import.meta.dirname,
            "node_modules/@resvg/resvg-wasm/index_bg.wasm"
          );
          const b64 = readFileSync(wasmPath).toString("base64");
          return `export default Uint8Array.from(atob(${JSON.stringify(b64)}), c => c.charCodeAt(0));`;
        }
        return null;
      }
    }
  ],
  resolve: {
    alias: {
      "cloudflare:workers": resolve(import.meta.dirname, "tests/shims/cloudflare-workers.ts")
    }
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"]
  }
});
