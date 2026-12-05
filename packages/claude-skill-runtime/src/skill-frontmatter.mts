/** Split a skill file into frontmatter and body. A null result means the fence is unclosed. */
export function splitSkillFrontmatter(
  content: string,
): { frontmatter?: string; body: string } | null {
  const text = content.replace(/^\uFEFF/, "");
  if (!/^---(?:\r?\n|$)/.test(text)) return { body: text };

  const match = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(text);
  return match
    ? { frontmatter: match[1] ?? "", body: text.slice(match[0].length) }
    : null;
}
