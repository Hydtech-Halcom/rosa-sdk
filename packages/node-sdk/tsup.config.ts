import { defineConfig } from "tsup";

const shebang = "#!/usr/bin/env node\n";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm", "cjs"],
    target: "es2022",
    platform: "node",
    dts: true,
    sourcemap: false,
    clean: false,
    splitting: false,
    treeshake: true,
  },
  {
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    target: "es2022",
    platform: "node",
    dts: false,
    sourcemap: false,
    clean: false,
    splitting: false,
    treeshake: true,
    banner: { js: shebang.trimEnd() },
    plugins: [
      {
        name: "single-shebang",
        renderChunk(code) {
          if (code.startsWith(shebang + shebang)) {
            return { code: code.slice(shebang.length) };
          }
          return undefined;
        },
      },
    ],
  },
]);
