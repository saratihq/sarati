import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const swc = createRequire(import.meta.url)("next/dist/build/swc") as {
  loadBindings: () => Promise<unknown>;
  minify: (code: string, options: object) => Promise<{ code: string; map?: string }>;
};

const RADIX = /\/node_modules\/(?:@radix-ui\/[^/]+|radix-ui)\/dist\//;

// Radix runs here minified by Next's own SWC, as it ships: a misplaced `@__PURE__` in its dist changes what it does.
const productionRadix: Plugin = {
  name: "production-radix",
  async transform(code, id) {
    if (!RADIX.test(id)) return null;
    await swc.loadBindings();
    return swc.minify(code, { compress: true, mangle: true, module: true, sourceMap: true });
  },
};

export default defineConfig({
  plugins: [productionRadix],
  test: {
    server: { deps: { inline: [RADIX] } },
    // jsdom everywhere: cookies, localStorage and `fetch` are load-bearing in the units under test.
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/**/*.spec.ts", "src/**/*.spec.tsx"],
    // The suite owns its environment. `TZ` because date formatting is under test and a machine's
    // own zone must not decide the expected output; the API URLs because they are inlined at build
    // time — inheriting them let a developer's `.env.local` pass what CI's `same-origin` failed.
    env: {
      TZ: "UTC",
      NEXT_PUBLIC_API_URL: "http://localhost:8001",
      NEXT_PUBLIC_AGENT_URL: "http://localhost:8010",
    },
    // A slow CI machine took over the default 5 s for a test that needs one here.
    testTimeout: 20_000,
    clearMocks: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
});
