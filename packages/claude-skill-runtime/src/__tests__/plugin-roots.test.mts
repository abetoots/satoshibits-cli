import path from "path";
import { beforeEach, describe, expect, it } from "vitest";
import { pluginSkillRoots, readPluginSkills } from "../plugin-roots.mjs";
import { createTempDir, createTestFile } from "./helpers.js";

describe("plugin skill discovery", () => {
  let home: string;

  beforeEach(() => {
    home = createTempDir("plugin-roots-test-");
  });

  function json(file: string, data: unknown): void {
    createTestFile(home, file, JSON.stringify(data));
  }

  it("uses the user installation of enabled providers", () => {
    const plugins = {
      "yes@remote": [
        { scope: "project", installPath: path.join(home, "project") },
        { scope: "user", installPath: path.join(home, "user") },
      ],
      "no@remote": [{ scope: "user", installPath: path.join(home, "disabled") }],
      "local@remote": [{ scope: "local", installPath: path.join(home, "local") }],
    };
    json(".claude/settings.json", {
      enabledPlugins: { "yes@remote": true, "no@remote": false, "local@remote": true },
    });
    json(".claude/plugins/installed_plugins.json", { version: 2, plugins });
    for (const name of ["project", "user", "disabled", "local"]) {
      json(`${name}/.claude-plugin/plugin.json`, { name });
    }

    expect(pluginSkillRoots(home)).toEqual([{ plugin: "user", dir: path.join(home, "user/skills") }]);
  });

  it("resolves the live directory marketplace and rejects entries that escape it", () => {
    const providers = ["current", "escape", "absolute"];
    json(".claude/settings.json", {
      enabledPlugins: Object.fromEntries(providers.map((name) => [`${name}@checkout`, true])),
    });
    json(".claude/plugins/installed_plugins.json", {
      version: 2,
      plugins: Object.fromEntries(providers.map((name) => [
        `${name}@checkout`, [{ scope: "user", installPath: path.join(home, "cached") }],
      ])),
    });
    json(".claude/plugins/known_marketplaces.json", {
      checkout: { source: { source: "directory", path: path.join(home, "live") } },
    });
    json("live/.claude-plugin/marketplace.json", {
      plugins: [
        { name: "current", source: "./plugins/current" },
        { name: "escape", source: "../outside" },
        { name: "absolute", source: path.join(home, "live/plugins/current") },
      ],
    });
    json("cached/.claude-plugin/plugin.json", { name: "cached" });
    json("outside/.claude-plugin/plugin.json", { name: "outside" });
    json("live/plugins/current/.claude-plugin/plugin.json", { name: "live" });

    expect(pluginSkillRoots(home)).toEqual([{ plugin: "live", dir: path.join(home, "live/plugins/current/skills") }]);
  });

  it("records both providers of a shared key, including prefixed names and lowercase files", () => {
    json(".claude/settings.json", { enabledPlugins: { "one@remote": true, "two@remote": true } });
    json(".claude/plugins/installed_plugins.json", {
      version: 2,
      plugins: {
        "one@remote": [{ scope: "user", installPath: path.join(home, "one") }],
        "two@remote": [{ scope: "user", installPath: path.join(home, "two") }],
      },
    });
    json("one/.claude-plugin/plugin.json", { name: "shared" });
    json("two/.claude-plugin/plugin.json", { name: "shared" });
    const first = createTestFile(home, "one/skills/renamed/skill.md", "---\nname: shared:demo\n---\n");
    const second = createTestFile(home, "two/skills/demo/SKILL.md", "# Demo\n");

    const { skills } = readPluginSkills(home);
    expect(Array.from(skills.keys())).toEqual(["shared:demo"]);
    expect(skills.get("shared:demo")).toMatchObject([
      { path: first, provider: "one@remote" },
      { path: second, provider: "two@remote" },
    ]);
  });
});
