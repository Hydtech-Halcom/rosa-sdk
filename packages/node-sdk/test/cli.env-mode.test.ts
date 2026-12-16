import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject, secureEnvFile } from "../src/cli";

const roots: string[] = [];

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "rosa-cli-mode-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("rosa-sdk init env permissions", () => {
  it("applies 0600 only on non-Windows platforms", () => {
    const calls: Array<{ path: string; mode: number }> = [];
    const chmod = (path: string, mode: number): void => {
      calls.push({ path, mode });
    };

    secureEnvFile(".env", "linux", chmod);
    expect(calls).toEqual([{ path: ".env", mode: 0o600 }]);

    calls.length = 0;
    secureEnvFile(".env", "win32", chmod);
    expect(calls).toEqual([]);
  });

  it("creates .env with restricted mode on non-Windows platforms", () => {
    const root = makeProject();
    initProject({ cwd: root });

    const envPath = join(root, ".env");
    expect(existsSync(envPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(envPath).mode & 0o777).toBe(0o600);
    }
  });
});
