import fs from "fs";
import path from "path";

import type { readPluginSkills } from "@satoshibits/claude-skill-runtime";

type PluginSkills = ReturnType<typeof readPluginSkills>["skills"];

/**
 * The canonical filename casings a skill's definition may use.
 *
 * Skills are discovered with a case-insensitive glob, so any code that later checks a
 * skill's existence or reads its content must accept the same casings — otherwise, on a
 * case-sensitive filesystem, a lowercase `skill.md` skill syncs and validates cleanly but
 * is treated as missing everywhere else ("scored but silently never surfaces").
 */
const SKILL_FILENAMES = ["SKILL.md", "skill.md"] as const;

/**
 * Resolve a skill's definition file, or null if none exists.
 *
 * Folder-skill existence checks share this resolver with document discovery.
 */
export function resolveSkillFile(
  skillsDir: string,
  name: string,
): string | null {
  for (const file of SKILL_FILENAMES) {
    const candidate = path.join(skillsDir, name, file);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Folder skills resolve on disk and qualified skills require a single plugin provider.
 */
export function skillExists(
  skillsDir: string,
  name: string,
  pluginSkills?: PluginSkills,
): boolean {
  if (name.includes(":")) return pluginSkills?.get(name)?.length === 1;
  return resolveSkillFile(skillsDir, name) !== null;
}

export function pluginConflict(claims: { provider: string }[]): string {
  return `Plugin skill is provided by multiple installations: ${claims
    .map(({ provider }) => provider)
    .sort()
    .join(", ")}`;
}
