/**
 * Composition test: sync → sync-status → validate → hook resolution.
 *
 * Every unit in this pipeline passed its own tests while the pipeline itself was broken:
 * `sync` wrote rules `validate` rejected as orphaned and the runtime could not load, and
 * `sync-status` reported "stale" immediately after a clean `sync`. Only an end-to-end
 * fixture catches that class of defect.
 */
import fs from "fs";
import yaml from "js-yaml";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "../../dist/src/bin/cli.js");
const HOOK = path.join(
  __dirname,
  "../../dist/src/templates/hooks/skill-activation-prompt.js",
);
const JSON_HOOK = path.join(
  __dirname,
  "../../dist/src/templates/hooks/skill-activation-json.js",
);

const SKILL_MD = (name: string, keyword: string) => `---
name: ${name}
description: ${name} description
x-smart-triggers:
  activationStrategy: suggestive
  promptTriggers:
    keywords:
      - ${keyword}
---

# ${name}
`;

const GUARANTEED_PLUGIN_SKILL = SKILL_MD("demo", "deploy").replace(
  "suggestive",
  "guaranteed",
);

describe("sync → sync-status → validate → hook pipeline", () => {
  let projectDir: string;
  let homeDir: string;

  function run(args: string, cwd: string): { stdout: string; code: number } {
    const r = spawnSync("node", [CLI, ...args.split(" ")], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    });
    return { stdout: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? 1 };
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-proj-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-home-"));
    fs.mkdirSync(path.join(homeDir, ".claude", "skills"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  describe("user-installed plugin skills", () => {
    interface Install {
      scope: string;
      installPath: string;
    }
    let enabled: Record<string, boolean>;
    let installs: Record<string, Install[]>;
    let config: string;

    function write(file: string, content: string): string {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    }

    function saveInstalls() {
      write(path.join(homeDir, ".claude/settings.json"), JSON.stringify({ enabledPlugins: enabled }));
      write(path.join(homeDir, ".claude/plugins/installed_plugins.json"), JSON.stringify({
        version: 2,
        plugins: installs,
      }));
    }

    function install(id: string, name: string, scope = "user"): string {
      const installPath = path.join(homeDir, "cache", id);
      enabled[id] = true;
      installs[id] = [{ scope, installPath }];
      saveInstalls();
      write(path.join(installPath, ".claude-plugin/plugin.json"), JSON.stringify({ name }));
      return installPath;
    }

    function pluginFile(root: string, folder: string, content: string): string {
      return write(path.join(root, "skills", folder, "SKILL.md"), content);
    }

    function rules(file = config) {
      expect(fs.existsSync(file)).toBe(true);
      const rulesFile = yaml.load(fs.readFileSync(file, "utf8")) as {
        skills: Record<string, unknown>;
        _sync: { manualSkills: string[]; syncedSkills: string[]; skillScopes: Record<string, string> };
      };
      return rulesFile;
    }

    function hook(cwd: string): string {
      const result = spawnSync("node", [JSON_HOOK], {
        cwd,
        input: JSON.stringify({
          cwd,
          session_id: "plugin",
          hook_event_name: "UserPromptSubmit",
          prompt: "help me deploy",
        }),
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          CLAUDE_PROJECT_DIR: "",
        },
      });
      expect(result.status).toBe(0);
      const output = JSON.parse(result.stdout) as {
        hookSpecificOutput?: { additionalContext?: string };
      };
      return output.hookSpecificOutput?.additionalContext ?? "";
    }

    beforeEach(() => {
      enabled = {};
      installs = {};
      config = path.join(homeDir, ".claude/skills/skill-rules.yaml");
    });

    it("compiles the manifest-qualified name and skips skills without triggers", () => {
      const plugin = install("catalog-entry@remote", "agent-skills");
      pluginFile(plugin, "renamed-folder", GUARANTEED_PLUGIN_SKILL);
      pluginFile(plugin, "quiet", "---\nname: quiet\n---\n");

      expect(run("sync", homeDir).code).toBe(0);
      expect(rules().skills).toEqual({
        "agent-skills:demo": {
          type: "domain",
          enforcement: "block",
          priority: "critical",
          description: "demo description",
          activationStrategy: "guaranteed",
          promptTriggers: { keywords: ["deploy"] },
        },
      });
      expect(run("validate", homeDir).code).toBe(0);
      expect(hook(projectDir)).toContain(path.join(plugin, "skills", "renamed-folder"));
    });

    it("excludes disabled plugins and non-user installs", () => {
      const active = install("active@remote", "agent-skills");
      const disabled = install("disabled@remote", "disabled");
      const project = install("project@remote", "project", "project");
      const local = install("local@remote", "local", "local");
      installs["active@remote"]!.unshift({ scope: "project", installPath: project });
      enabled["disabled@remote"] = false;
      saveInstalls();
      for (const plugin of [active, disabled, project, local]) {
        pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      }
      pluginFile(project, "project-only", SKILL_MD("project-only", "deploy"));

      run("sync", homeDir);
      expect(Object.keys(rules().skills)).toEqual(["agent-skills:demo"]);
    });

    it.each(["project", "home"])("injects the skill directory and full file from %s", (location) => {
      const plugin = install("agent-skills@remote", "agent-skills");
      const skill = pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      const configContents = {
        skills: {
          "agent-skills:demo": {
            type: "domain",
            enforcement: "block",
            priority: "critical",
            description: "a plugin skill",
            activationStrategy: "guaranteed",
            promptTriggers: { keywords: ["deploy"] },
          },
        },
      };
      const cwd = location === "home" ? homeDir : projectDir;
      write(path.join(homeDir, ".claude/skills/skill-rules.json"), JSON.stringify(configContents));
      expect(hook(cwd)).not.toContain(path.dirname(skill));

      write(config, yaml.dump(configContents));
      expect(hook(cwd)).toContain(
        `Base directory for this skill: ${path.dirname(skill)}\n${GUARANTEED_PLUGIN_SKILL}`,
      );
    });

    it("compiles a user folder skill and a plugin skill with the same name", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      write(path.join(homeDir, ".claude/skills/demo/SKILL.md"), SKILL_MD("demo", "folder"));

      run("sync", homeDir);

      expect(Object.keys(rules().skills)).toEqual(["agent-skills:demo", "demo"]);
    });

    it("neither compiles plugin rules in a project nor injects a project-declared plugin rule", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      pluginFile(plugin, "personal", GUARANTEED_PLUGIN_SKILL.replaceAll("demo", "personal"));
      write(path.join(projectDir, ".claude/skills/project/SKILL.md"), SKILL_MD("project", "project"));
      const projectConfig = path.join(projectDir, ".claude/skills/skill-rules.yaml");
      run("sync", homeDir);
      run("sync", projectDir);
      expect(Object.keys(rules(projectConfig).skills)).toEqual(["project"]);
      expect(run("sync-status", projectDir).code).toBe(0);

      const home = rules();
      const demo = home.skills["agent-skills:demo"];
      expect(demo).toBeDefined();
      write(projectConfig, yaml.dump({ skills: { "agent-skills:demo": demo } }));
      const output = hook(projectDir);
      expect(output).toContain(path.join(plugin, "skills", "personal"));
      expect(output).not.toContain(path.join(plugin, "skills", "demo"));
    });

    it("keeps an uninstalled plugin's rule and names it in the validation error", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      const other = install("other@remote", "other");
      pluginFile(other, "other", SKILL_MD("other", "other-keyword"));
      run("sync", homeDir);
      const demo = rules().skills["agent-skills:demo"];
      expect(demo).toBeDefined();
      delete installs["agent-skills@remote"];
      saveInstalls();

      run("sync", homeDir);
      expect(rules().skills["agent-skills:demo"]).toEqual(demo);
      expect(hook(projectDir)).not.toContain(path.join(plugin, "skills", "demo"));
      const result = run("validate", homeDir);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("agent-skills");
      expect(result.stdout).toContain("other:other");
    });

    it("sorts rule and metadata keys and leaves an unchanged file byte-identical", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      pluginFile(plugin, "a-directory", SKILL_MD("zulu", "zulu"));
      pluginFile(plugin, "z-directory", SKILL_MD("alpha", "alpha"));
      const manualRule = {
        type: "domain", enforcement: "suggest", priority: "medium", description: "manual",
      };
      write(config, yaml.dump({ skills: { zebra: manualRule, aardvark: manualRule } }));

      run("sync", homeDir);
      const { skills, _sync } = rules();
      expect(Object.keys(skills)).toEqual(["aardvark", "agent-skills:alpha", "agent-skills:zulu", "zebra"]);
      expect(_sync.syncedSkills).toEqual(["agent-skills:alpha", "agent-skills:zulu"]);
      expect(_sync.manualSkills).toEqual(["aardvark", "zebra"]);
      expect(Object.keys(_sync.skillScopes)).toEqual(_sync.syncedSkills);
      const first = fs.readFileSync(config);
      fs.utimesSync(config, 1_700_000_000, 1_700_000_000);
      const mtime = fs.statSync(config).mtimeMs;
      run("sync", homeDir);
      expect(fs.readFileSync(config)).toEqual(first);
      expect(fs.statSync(config).mtimeMs).toBe(mtime);
    });

    it("tracks added plugin triggers from the live directory marketplace", () => {
      const cached = install("catalog-entry@local", "agent-skills");
      pluginFile(cached, "demo", SKILL_MD("demo", "cached-keyword"));
      const marketplace = path.join(homeDir, "marketplace");
      const live = path.join(marketplace, "plugins/current");
      write(path.join(homeDir, ".claude/plugins/known_marketplaces.json"), JSON.stringify({
        local: { source: { source: "directory", path: marketplace }, installLocation: marketplace },
      }));
      write(path.join(marketplace, ".claude-plugin/marketplace.json"), JSON.stringify({
        name: "local", plugins: [{ name: "catalog-entry", source: "./plugins/current" }],
      }));
      write(path.join(live, ".claude-plugin/plugin.json"), JSON.stringify({ name: "agent-skills" }));
      pluginFile(live, "demo", GUARANTEED_PLUGIN_SKILL);
      const quiet = pluginFile(live, "quiet", "---\nname: quiet\n---\n");

      run("sync", homeDir);
      expect(rules().skills["agent-skills:demo"]).toMatchObject({ promptTriggers: { keywords: ["deploy"] } });
      expect(rules().skills).not.toHaveProperty("agent-skills:quiet");
      expect(hook(projectDir)).toContain(path.join(live, "skills", "demo"));
      expect(run("sync-status", homeDir).code).toBe(0);
      write(quiet, SKILL_MD("quiet", "quiet-keyword"));
      expect(run("sync-status", homeDir).code).toBe(1);
      run("sync", homeDir);
      expect(run("sync-status", homeDir).code).toBe(0);
      expect(rules().skills["agent-skills:quiet"]).toBeDefined();
    });

    it("drops the sync-owned rule when an installed skill loses its entire trigger block", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      const demo = pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      pluginFile(plugin, "other", SKILL_MD("other", "other-keyword"));
      run("sync", homeDir);
      expect(Object.keys(rules().skills)).toEqual(["agent-skills:demo", "agent-skills:other"]);

      write(demo, "---\nname: demo\ndescription: demo description\n---\n");
      expect(run("sync-status", homeDir).code).toBe(1);
      run("sync", homeDir);
      expect(Object.keys(rules().skills)).toEqual(["agent-skills:other"]);
      expect(run("sync-status", homeDir).code).toBe(0);
    });

    it("preserves the sync-owned rule when an installed skill cannot be parsed", () => {
      const plugin = install("agent-skills@remote", "agent-skills");
      const demo = pluginFile(plugin, "demo", GUARANTEED_PLUGIN_SKILL);
      pluginFile(plugin, "other", SKILL_MD("other", "other-keyword"));
      run("sync", homeDir);
      const synced = rules();
      expect(synced.skills["agent-skills:demo"]).toBeDefined();
      write(demo, "---\nname: demo\nx-smart-triggers: [\n---\n");
      run("sync", homeDir);

      expect(rules().skills).toEqual(synced.skills);
      expect(rules()._sync.syncedSkills).toContain("agent-skills:demo");
    });

    it("rejects a key claimed by two enabled providers and names both", () => {
      const first = install("first@one", "agent-skills");
      pluginFile(first, "demo", GUARANTEED_PLUGIN_SKILL);
      pluginFile(first, "other", GUARANTEED_PLUGIN_SKILL.replaceAll("demo", "other"));
      run("sync", homeDir);
      expect(rules().skills["agent-skills:demo"]).toBeDefined();
      const second = install("second@two", "agent-skills");
      pluginFile(second, "demo", GUARANTEED_PLUGIN_SKILL);
      expect(hook(projectDir)).not.toContain("agent-skills:demo");

      const synced = run("sync", homeDir);
      expect(synced.code).toBe(0);
      expect(Object.keys(rules().skills)).toEqual(["agent-skills:other"]);
      expect(run("sync-status", homeDir).code).toBe(0);
      const validation = run("validate", homeDir);
      expect(validation.code).toBe(1);
      for (const output of [synced.stdout, validation.stdout]) {
        expect(output).toContain("agent-skills:demo");
        expect(output).toContain("first@one");
        expect(output).toContain("second@two");
      }
    });
  });

  it("a project skill survives the whole pipeline", () => {
    // authored in the documented location
    const dir = path.join(projectDir, ".claude", "skills", "proj-tool");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), SKILL_MD("proj-tool", "deploy"));

    run("sync", projectDir);
    // assert on the artifact, not the console summary
    expect(
      fs.readFileSync(
        path.join(projectDir, ".claude/skills/skill-rules.yaml"),
        "utf8",
      ),
    ).toContain("proj-tool");

    // sync-status must not report stale immediately after a clean sync
    const status = run("sync-status", projectDir);
    expect(status.code).toBe(0);

    // validate must not call the freshly-synced rule orphaned
    const validated = run("validate", projectDir);
    expect(validated.stdout).not.toContain("SKILL.md not found");
    expect(validated.code).toBe(0);

    // and the hook must actually resolve it
    const hook = spawnSync("node", [HOOK], {
      input: JSON.stringify({
        cwd: projectDir,
        session_id: "pipeline-1",
        hook_event_name: "UserPromptSubmit",
        prompt: "help me deploy",
      }),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CLAUDE_PROJECT_DIR: undefined as unknown as string,
      },
    });
    expect(hook.stdout).toContain("proj-tool");
  });

  it("a personal skill survives the pipeline when synced from home", () => {
    const dir = path.join(homeDir, ".claude", "skills", "personal-tool");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      SKILL_MD("personal-tool", "personal"),
    );

    run("sync", homeDir);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude/skills/skill-rules.yaml"),
        "utf8",
      ),
    ).toContain("personal-tool");

    const status = run("sync-status", homeDir);
    expect(status.code).toBe(0);

    const validated = run("validate", homeDir);
    expect(validated.code).toBe(0);

    // resolvable from an unrelated project via user scope
    const hook = spawnSync("node", [HOOK], {
      input: JSON.stringify({
        cwd: projectDir,
        session_id: "pipeline-2",
        hook_event_name: "UserPromptSubmit",
        prompt: "a personal matter",
      }),
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CLAUDE_PROJECT_DIR: undefined as unknown as string,
      },
    });
    expect(hook.stdout).toContain("personal-tool");
  });

  it("clears synced entries when the last SKILL.md is deleted, instead of deadlocking", () => {
    // sync used to return early on zero skill files, so a config whose skills were all
    // deleted stayed stale forever and `sync` refused to repair it
    const dir = path.join(projectDir, ".claude", "skills", "doomed");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), SKILL_MD("doomed", "deploy"));

    run("sync", projectDir);
    expect(run("sync-status", projectDir).code).toBe(0);

    fs.rmSync(dir, { recursive: true, force: true });
    run("sync", projectDir);

    expect(
      fs.readFileSync(
        path.join(projectDir, ".claude/skills/skill-rules.yaml"),
        "utf8",
      ),
    ).not.toContain("doomed");
    expect(run("sync-status", projectDir).code).toBe(0);
  });

  it("drops personal entries an older release copied into a project config", () => {
    // migration: preserving them as "manual" would keep the shadowing bug alive
    fs.mkdirSync(path.join(projectDir, ".claude", "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, ".claude/skills/skill-rules.yaml"),
      `version: "2.0"
skills:
  personal-tool:
    type: domain
    enforcement: suggest
    priority: high
    description: "copied by an older sync"
    promptTriggers:
      keywords: [personal]
_sync:
  skillScopes:
    personal-tool: personal
`,
      "utf8",
    );

    run("sync", projectDir);

    expect(
      fs.readFileSync(
        path.join(projectDir, ".claude/skills/skill-rules.yaml"),
        "utf8",
      ),
    ).not.toContain("personal-tool");
  });

  it("syncing a project does not report personal skills as stale afterwards", () => {
    const personal = path.join(homeDir, ".claude", "skills", "personal-tool");
    fs.mkdirSync(personal, { recursive: true });
    fs.writeFileSync(
      path.join(personal, "SKILL.md"),
      SKILL_MD("personal-tool", "personal"),
    );
    const proj = path.join(projectDir, ".claude", "skills", "proj-tool");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "SKILL.md"), SKILL_MD("proj-tool", "deploy"));

    run("sync", projectDir);

    // the read path must apply the same scope filter as the write path
    const status = run("sync-status", projectDir);
    expect(status.code).toBe(0);
  });
});

describe("sync drop predicate is gated on file existence", () => {
  let projectDir: string;
  let homeDir: string;

  function run(args: string, cwd: string): { stdout: string; code: number } {
    const r = spawnSync("node", [CLI, ...args.split(" ")], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    });
    return { stdout: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? 1 };
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-proj-"));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-home-"));
    fs.mkdirSync(path.join(homeDir, ".claude", "skills"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  function writeSkill(name: string, keyword: string): void {
    const dir = path.join(projectDir, ".claude", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name}\nx-smart-triggers:\n  activationStrategy: suggestive\n  promptTriggers:\n    keywords: [${keyword}]\n---\n\n# ${name}\n`,
    );
  }

  const rulesFile = () =>
    fs.readFileSync(
      path.join(projectDir, ".claude/skills/skill-rules.yaml"),
      "utf8",
    );

  it("preserves a rule whose SKILL.md still exists but failed to parse", () => {
    writeSkill("kept", "kept");
    writeSkill("broken", "broken");
    run("sync", projectDir);
    expect(rulesFile()).toContain("broken");

    // corrupt the frontmatter — the FILE still exists
    fs.writeFileSync(
      path.join(projectDir, ".claude/skills/broken/SKILL.md"),
      "not: [valid yaml\n",
    );
    const result = run("sync", projectDir);

    // not dropped, and not misdiagnosed as "SKILL.md no longer exists"
    expect(rulesFile()).toContain("broken");
    expect(result.stdout).not.toContain("no longer exists");
  });

  it("keeps a transiently-broken synced skill sync-owned, so a LATER deletion still drops it", () => {
    // regression: preserving a parse-error skill as "manual" dropped its scope metadata,
    // permanently defeating the stale-drop — a clean → corrupt → delete sequence left the
    // rule lingering forever
    writeSkill("survivor", "survivor");
    run("sync", projectDir);

    // corrupt (file present) — rule preserved, must stay sync-owned
    fs.writeFileSync(
      path.join(projectDir, ".claude/skills/survivor/SKILL.md"),
      "not: [valid yaml\n",
    );
    run("sync", projectDir);
    expect(rulesFile()).toContain("survivor");

    // now delete the file entirely — the drop must fire because scope was carried forward
    fs.rmSync(path.join(projectDir, ".claude/skills/survivor"), {
      recursive: true,
      force: true,
    });
    const result = run("sync", projectDir);

    expect(rulesFile()).not.toContain("survivor");
    expect(result.stdout).toContain("no longer exists");
  });

  it("drops a rule only when its SKILL.md is genuinely gone", () => {
    writeSkill("doomed", "doomed");
    run("sync", projectDir);
    expect(rulesFile()).toContain("doomed");

    fs.rmSync(path.join(projectDir, ".claude/skills/doomed"), {
      recursive: true,
      force: true,
    });
    const result = run("sync", projectDir);

    expect(rulesFile()).not.toContain("doomed");
    expect(result.stdout).toContain("no longer exists");
  });
});
