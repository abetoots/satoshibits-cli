import fs from "fs";
import path from "path";
import yaml from "js-yaml";

import { splitSkillFrontmatter } from "./skill-frontmatter.mjs";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readJson(file: string): Record<string, unknown> {
  try {
    return record(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return {};
  }
}

interface PluginSkillRoot {
  plugin: string;
  dir: string;
}

function installedRoots(home: string): (PluginSkillRoot & { provider: string })[] {
  const claude = path.join(home, ".claude");
  const pluginsDir = path.join(claude, "plugins");
  const enabled = record(readJson(path.join(claude, "settings.json")).enabledPlugins);
  const installs = record(readJson(path.join(pluginsDir, "installed_plugins.json")).plugins);
  const marketplaces = readJson(path.join(pluginsDir, "known_marketplaces.json"));
  const roots: (PluginSkillRoot & { provider: string })[] = [];

  for (const [provider, isEnabled] of Object.entries(enabled)) {
    if (isEnabled !== true) continue;
    const entries = installs[provider];
    if (!Array.isArray(entries)) continue;
    const install = entries.map(record).find((entry) => entry.scope === "user");
    if (!install) continue;

    const [entryName, marketName] = provider.split("@");
    const source = record(record(marketplaces[marketName ?? ""]).source);
    let root = install.installPath;
    if (source.source === "directory") {
      if (typeof source.path !== "string" || !path.isAbsolute(source.path)) continue;
      const marketplace = readJson(path.join(source.path, ".claude-plugin", "marketplace.json"));
      const entries: unknown[] = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
      const entry = entries.map(record).find((candidate) => candidate.name === entryName);
      if (!entry) continue;
      if (typeof entry.source === "string") {
        const livePath = path.resolve(source.path, entry.source);
        const relative = path.relative(source.path, livePath);
        if (path.isAbsolute(entry.source) || path.isAbsolute(relative) ||
            relative.split(path.sep)[0] === "..") continue;
        root = livePath;
      }
    }
    if (typeof root !== "string" || !path.isAbsolute(root)) continue;

    const { name } = readJson(path.join(root, ".claude-plugin", "plugin.json"));
    if (typeof name !== "string" || !name || /[:/\\]/.test(name)) continue;
    roots.push({ plugin: name, dir: path.join(root, "skills"), provider });
  }
  return roots;
}

/** Skills directories for enabled user installations. */
export function pluginSkillRoots(home: string): PluginSkillRoot[] {
  return installedRoots(home).map(({ plugin, dir }) => ({ plugin, dir }));
}

interface PluginSkillFile {
  path: string;
  content: string;
  provider: string;
}

function skillName(content: string, folder: string): string {
  const frontmatter = splitSkillFrontmatter(content)?.frontmatter;
  if (!frontmatter) return folder;
  try {
    const { name } = record(yaml.load(frontmatter));
    return typeof name === "string" && name ? name : folder;
  } catch {
    return folder;
  }
}

/** Index claims from each enabled provider so the hook and compiler agree on collisions. */
export function readPluginSkills(home: string): {
  activePlugins: Set<string>;
  skills: Map<string, PluginSkillFile[]>;
} {
  const activePlugins = new Set<string>();
  const skills = new Map<string, PluginSkillFile[]>();
  for (const { plugin, dir, provider } of installedRoots(home)) {
    activePlugins.add(plugin);
    let folders: fs.Dirent[];
    try {
      folders = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!folder.isDirectory() && !folder.isSymbolicLink()) continue;
      for (const file of ["SKILL.md", "skill.md"]) {
        const skillPath = path.join(dir, folder.name, file);
        let content: string;
        try {
          content = fs.readFileSync(skillPath, "utf8");
        } catch {
          continue;
        }
        const rawName = skillName(content, folder.name);
        const prefix = `${plugin}:`;
        const key = rawName.startsWith(prefix) ? rawName : prefix + rawName;
        const claims = skills.get(key) ?? [];
        claims.push({ path: skillPath, provider, content });
        skills.set(key, claims);
        break;
      }
    }
  }
  return { activePlugins, skills };
}
