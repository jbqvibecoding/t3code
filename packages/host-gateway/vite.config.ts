import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: { "t3-host-gateway": "src/bin.ts" },
    target: "node22",
    dts: false,
    // One file with everything in it, to run where this repository is not.
    deps: { alwaysBundle: (id) => !id.startsWith("node:"), onlyBundle: false },
    outputOptions: { codeSplitting: false },
  },
});
