import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../src/cli";

const roots: string[] = [];
const KEY_PATTERN = /^ROSA_API_KEY=rosa_[0-9a-f]{40}$/m;

function makeProject(pkg?: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "rosa-cli-"));
  roots.push(root);
  if (pkg) {
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("rosa-sdk init", () => {
  it("scaffolds a Next.js route under src/app when present", () => {
    const root = makeProject({ dependencies: { next: "15.0.0" } });
    mkdirSync(join(root, "src", "app"), { recursive: true });

    const result = initProject({ cwd: root });

    expect(result.files).toEqual(["src/app/rosa/route.ts", "ROSA_SDK.md"]);
    const source = readFileSync(join(root, "src/app/rosa/route.ts"), "utf8");
    expect(source).toContain(
      'import { createRosaConnector } from "@hydtech/rosa-sdk";',
    );
    expect(source).not.toContain("@hydtech/rosa-connector");
    expect(source).toContain("export const { GET, POST } = rosa.fetch();");
    const guide = readFileSync(join(root, "ROSA_SDK.md"), "utf8");
    expect(guide.startsWith("# ROSA SDK Quick Guide")).toBe(true);
    expect(guide).toContain("@hydtech/rosa-sdk");
    expect(guide).toContain("401");
    expect(guide).toContain("GET /rosa");
    expect(guide).toContain("POST /rosa");
    expect(readFileSync(join(root, ".env"), "utf8")).toMatch(KEY_PATTERN);
  });

  it("falls back to app/rosa/route.ts when src/app is absent", () => {
    const root = makeProject({ devDependencies: { next: "15.0.0" } });

    const result = initProject({ cwd: root });

    expect(result.files).toEqual(["app/rosa/route.ts", "ROSA_SDK.md"]);
    expect(existsSync(join(root, "app/rosa/route.ts"))).toBe(true);
  });

  it("scaffolds an Express adapter in TypeScript projects", () => {
    const root = makeProject({ dependencies: { express: "4.21.0" } });
    writeFileSync(join(root, "tsconfig.json"), "{}");

    const result = initProject({ cwd: root });

    expect(result.files).toEqual(["rosa.ts", "ROSA_SDK.md"]);
    const source = readFileSync(join(root, "rosa.ts"), "utf8");
    expect(source).toContain(
      'import { createRosaConnector } from "@hydtech/rosa-sdk";',
    );
    expect(source).toContain("const rosa = createRosaConnector");
  });

  it("scaffolds CommonJS rosa.js for Express projects without TypeScript", () => {
    const root = makeProject({ dependencies: { express: "4.21.0" } });

    const result = initProject({ cwd: root });

    expect(result.files).toEqual(["rosa.js", "ROSA_SDK.md"]);
    const source = readFileSync(join(root, "rosa.js"), "utf8");
    expect(source).toContain(
      'const { createRosaConnector } = require("@hydtech/rosa-sdk");',
    );
    expect(source).toContain("module.exports = rosa");
  });

  it("patches CommonJS Express entrypoints idempotently", () => {
    const root = makeProject({ dependencies: { express: "4.21.0" } });
    writeFileSync(
      join(root, "server.js"),
      `const express = require("express");
const app = express();
app.listen(3000);
`,
    );

    const first = initProject({ cwd: root });
    const patched = readFileSync(join(root, "server.js"), "utf8");

    expect(first.patchedEntrypoint).toBe("server.js");
    expect(patched).toContain('const rosa = require("./rosa.js");');
    expect(patched).toContain('app.all("/rosa", rosa.express());');
    expect(patched.indexOf('app.all("/rosa"')).toBeLessThan(
      patched.indexOf("app.listen(3000"),
    );

    initProject({ cwd: root });
    expect(readFileSync(join(root, "server.js"), "utf8")).toBe(patched);
  });

  it("can skip entrypoint patching with --no-patch", () => {
    const root = makeProject({ dependencies: { express: "4.21.0" } });
    writeFileSync(
      join(root, "server.js"),
      `const express = require("express");
const app = express();
app.listen(3000);
`,
    );

    const result = initProject({ cwd: root, noPatch: true });

    expect(result.patchSkipped).toBe(true);
    expect(readFileSync(join(root, "server.js"), "utf8")).not.toContain(
      "rosa.express()",
    );
  });

  it("scaffolds a standalone node:http server on port 3005", () => {
    const root = makeProject({ dependencies: {} });

    const result = initProject({ cwd: root });

    expect(result.files).toEqual(["rosa-server.mjs", "ROSA_SDK.md"]);
    const source = readFileSync(join(root, "rosa-server.mjs"), "utf8");
    expect(source).toContain(
      'import { createRosaConnector } from "@hydtech/rosa-sdk";',
    );
    expect(source).toContain("createServer(rosa.node())");
    expect(source).toContain("3005");
  });

  it("generates a key and appends it without clobbering .env", () => {
    const root = makeProject({ dependencies: {} });
    writeFileSync(join(root, ".env"), "EXISTING=1");

    const result = initProject({ cwd: root });
    const env = readFileSync(join(root, ".env"), "utf8");

    expect(result.apiKey).toMatch(/^rosa_[0-9a-f]{40}$/);
    expect(env).toBe(
      `EXISTING=1\nROSA_API_KEY=${result.apiKey}\nAPP_BASE_URL=http://localhost:3000\nAPP_INTERNAL_TOKEN=\n`,
    );
    expect(env.match(/ROSA_API_KEY=/g)).toHaveLength(1);
  });

  it("preserves an existing ROSA_API_KEY and adds app variables", () => {
    const root = makeProject({ dependencies: {} });
    const original = "ROSA_API_KEY=manual-key\nOTHER=1\n";
    writeFileSync(join(root, ".env"), original);

    const result = initProject({ cwd: root });

    expect(result.apiKey).toBeUndefined();
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(
      "ROSA_API_KEY=manual-key\nOTHER=1\nAPP_BASE_URL=http://localhost:3000\nAPP_INTERNAL_TOKEN=\n",
    );
  });

  it("protects existing endpoint and guide files unless --force is used", () => {
    const root = makeProject({ dependencies: { next: "15.0.0" } });
    mkdirSync(join(root, "app/rosa"), { recursive: true });
    writeFileSync(join(root, "app/rosa/route.ts"), "custom route\n");
    writeFileSync(join(root, "ROSA_SDK.md"), "custom guide\n");

    const skipped = initProject({ cwd: root });
    expect(skipped.files).toEqual([]);
    expect(skipped.skipped).toEqual(["app/rosa/route.ts", "ROSA_SDK.md"]);
    expect(readFileSync(join(root, "app/rosa/route.ts"), "utf8")).toBe(
      "custom route\n",
    );
    expect(readFileSync(join(root, "ROSA_SDK.md"), "utf8")).toBe(
      "custom guide\n",
    );

    const forced = initProject({ cwd: root, force: true });
    expect(forced.files).toEqual(["app/rosa/route.ts", "ROSA_SDK.md"]);
    expect(readFileSync(join(root, "app/rosa/route.ts"), "utf8")).toContain(
      "createRosaConnector",
    );
    expect(readFileSync(join(root, "ROSA_SDK.md"), "utf8")).toContain(
      "@hydtech/rosa-sdk",
    );

    const env = readFileSync(join(root, ".env"), "utf8");
    expect(env.match(/ROSA_API_KEY=/g)).toHaveLength(1);
  });

  it("protects rosa.manifest.json and overwrites it with --force", () => {
    const root = makeProject();
    writeFileSync(
      join(root, "openapi.json"),
      JSON.stringify({
        openapi: "3.0.0",
        paths: { "/api/devices": { get: { summary: "List devices" } } },
      }),
    );

    const first = initProject({ cwd: root });
    expect(first.files).toEqual([
      "rosa.manifest.json",
      "rosa-server.mjs",
      "ROSA_SDK.md",
    ]);

    writeFileSync(join(root, "rosa.manifest.json"), '{"custom":true}\n');
    const skipped = initProject({ cwd: root });
    expect(skipped.skipped).toContain("rosa.manifest.json");
    expect(readFileSync(join(root, "rosa.manifest.json"), "utf8")).toBe(
      '{"custom":true}\n',
    );

    const forced = initProject({ cwd: root, force: true });
    expect(forced.files).toContain("rosa.manifest.json");
    const manifest = JSON.parse(
      readFileSync(join(root, "rosa.manifest.json"), "utf8"),
    ) as { tables: Array<{ name: string }> };
    expect(manifest.tables.map((table) => table.name)).toEqual(["devices"]);
  });
});
