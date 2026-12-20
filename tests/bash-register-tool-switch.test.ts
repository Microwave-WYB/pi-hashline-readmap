import { afterEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import {
  __resetHashlineSettingsPathsForTest,
  __setHashlineSettingsPathsForTest,
  resolveBashRegisterTool,
} from "../src/hashline-settings.js";
import init from "../index.js";

function tempRoot(prefix: string): string {
  return join(tmpdir(), `${prefix}-${randomBytes(6).toString("hex")}`);
}

describe("resolveBashRegisterTool", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    delete process.env.PI_HASHLINE_BASH_REGISTER_TOOL;
    __resetHashlineSettingsPathsForTest();
    await Promise.all(cleanup.map((path) => rm(path, { recursive: true, force: true })));
    cleanup.length = 0;
  });

  it("defaults to true when neither settings nor env say otherwise", () => {
    const root = tempRoot("bash-register-default");
    cleanup.push(root);
    __setHashlineSettingsPathsForTest({
      globalSettingsPath: join(root, "home/.pi/agent/hashline-readmap/settings.json"),
      projectSettingsPath: join(root, "repo/.pi/hashline-readmap/settings.json"),
    });

    expect(resolveBashRegisterTool({})).toBe(true);
  });

  it("reads bash.registerTool from global JSON settings", async () => {
    const root = tempRoot("bash-register-json");
    cleanup.push(root);
    const globalSettingsPath = join(root, "home/.pi/agent/hashline-readmap/settings.json");
    await mkdir(join(globalSettingsPath, ".."), { recursive: true });
    await writeFile(globalSettingsPath, JSON.stringify({ bash: { registerTool: false } }));
    __setHashlineSettingsPathsForTest({
      globalSettingsPath,
      projectSettingsPath: join(root, "repo/.pi/hashline-readmap/settings.json"),
    });

    expect(resolveBashRegisterTool({})).toBe(false);
  });

  it("lets PI_HASHLINE_BASH_REGISTER_TOOL override JSON in both directions", async () => {
    const root = tempRoot("bash-register-env");
    cleanup.push(root);
    const globalSettingsPath = join(root, "home/.pi/agent/hashline-readmap/settings.json");
    await mkdir(join(globalSettingsPath, ".."), { recursive: true });
    __setHashlineSettingsPathsForTest({
      globalSettingsPath,
      projectSettingsPath: join(root, "repo/.pi/hashline-readmap/settings.json"),
    });

    await writeFile(globalSettingsPath, JSON.stringify({ bash: { registerTool: false } }));
    expect(resolveBashRegisterTool({ PI_HASHLINE_BASH_REGISTER_TOOL: "1" })).toBe(true);

    await writeFile(globalSettingsPath, JSON.stringify({ bash: { registerTool: true } }));
    expect(resolveBashRegisterTool({ PI_HASHLINE_BASH_REGISTER_TOOL: "0" })).toBe(false);
  });
});

describe("extension registration with bash.registerTool", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    delete process.env.PI_HASHLINE_BASH_REGISTER_TOOL;
    __resetHashlineSettingsPathsForTest();
    await Promise.all(cleanup.map((path) => rm(path, { recursive: true, force: true })));
    cleanup.length = 0;
  });

  function registeredToolNames(): string[] {
    const names: string[] = [];
    init({
      registerTool(def: { name: string }) { names.push(def.name); },
      on() {},
      events: { emit() {}, on() {} },
    } as any);
    return names;
  }

  it("skips the bash tool and keeps every other tool when bash.registerTool is false", async () => {
    const root = tempRoot("bash-register-off");
    cleanup.push(root);
    const globalSettingsPath = join(root, "home/.pi/agent/hashline-readmap/settings.json");
    await mkdir(join(globalSettingsPath, ".."), { recursive: true });
    await writeFile(globalSettingsPath, JSON.stringify({ bash: { registerTool: false } }));
    __setHashlineSettingsPathsForTest({
      globalSettingsPath,
      projectSettingsPath: join(root, "repo/.pi/hashline-readmap/settings.json"),
    });

    const names = registeredToolNames();
    expect(names).not.toContain("bash");
    for (const name of ["read", "edit", "grep", "ast_search", "write", "ls", "find", "nu"]) {
      expect(names).toContain(name);
    }
  });

  it("registers the bash tool by default", () => {
    const root = tempRoot("bash-register-on");
    cleanup.push(root);
    __setHashlineSettingsPathsForTest({
      globalSettingsPath: join(root, "home/.pi/agent/hashline-readmap/settings.json"),
      projectSettingsPath: join(root, "repo/.pi/hashline-readmap/settings.json"),
    });

    expect(registeredToolNames()).toContain("bash");
  });
});
