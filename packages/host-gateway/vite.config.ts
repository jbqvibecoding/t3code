import "vite-plus/test/config";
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
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
    // As long as apps/server allows: these tests start real T3 Code servers too.
    testTimeout: 120_000,
  },
});
