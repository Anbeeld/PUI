"use strict";

// These functions are embedded in the pinned Pi SDK and CLI. The trust gate and
// the project resource collector must agree, including for worktree .git files.
function puiRepositorySkillRoots(cwd) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const ancestors = [];
  const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
  const homes = [process.env.HOME, process.getBuiltinModule("node:os").homedir()]
    .filter(Boolean).map(home => fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home));
  if (!fs.existsSync(cwd)) return [];
  let dir = fs.realpathSync(cwd);
  for (;;) {
    if (homes.some(home => path.relative(home, dir) === "")) return [];
    ancestors.push(dir);
    const git = stat(path.join(dir, ".git"));
    if (git?.isDirectory() || git?.isFile()) break;
    const parent = path.dirname(dir);
    if (dir === parent) return [];
    dir = parent;
  }
  const roots = [];
  for (const dir of ancestors) {
    for (const name of [".claude", ".github", ".gemini", ".codex"]) {
      const baseDir = path.join(dir, name);
      const root = path.join(baseDir, "skills");
      if (stat(baseDir)?.isDirectory() && stat(root)?.isDirectory()) roots.push({ baseDir, root });
    }
  }
  return roots;
}

// Pi's native .agents collector follows symbolic links and accepts loose
// Markdown files. Only opt standard, self-contained skill entries in here.
function puiRepositorySkillFiles(root, matcher) {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const files = [];
  function visit(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    // Check the exact paths Pi opens, including aliases on case-insensitive volumes.
    for (const name of IGNORE_FILE_NAMES) {
      const stat = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return;
    }
    addIgnoreRules(matcher, dir, root);
    const relative = name => path.relative(root, path.join(dir, name)).split(path.sep).join("/");
    const skill = entries.find(entry => entry.name === "SKILL.md");
    if (skill) {
      const file = path.join(dir, skill.name);
      if (skill.isFile() && !matcher.ignores(relative(skill.name)) && fs.lstatSync(file).nlink === 1) files.push(file);
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (!matcher.ignores(relative(entry.name) + "/")) visit(path.join(dir, entry.name));
    }
  }
  visit(root);
  return files;
}

function patchRepositorySkills(source, kind) {
  if (source.includes("puiRepositorySkillRoots")) throw new Error("Repository skills already patched");
  const trust = kind === "trust";
  if (!trust && kind !== "discovery") throw new Error("Unknown repository skills target");
  const anchors = trust ? [
    "export function hasTrustRequiringProjectResources(cwd) {",
    "function hasTrustRequiringProjectResources(cwd){",
  ] : [
    'addResources("skills", collectAutoSkillEntries(agentsSkillsDir, "agents"), agentsMetadata, projectOverrides.skills, agentsBaseDir);\n        }',
    'addResources("skills",collectAutoSkillEntries(agentsSkillsDir,"agents"),agentsMetadata,projectOverrides.skills,agentsBaseDir)}',
  ];
  const matches = anchors.filter(anchor => source.includes(anchor));
  if (matches.length !== 1 || source.split(matches[0]).length !== 2) {
    throw new Error("Unexpected Pi repository skills " + kind + " anchor");
  }
  const anchor = matches[0];
  const matcher = anchor === anchors[0] ? "ignore()" : "(0,import_ignore.default)()";
  // Identical emitted bytes on LF and CRLF checkouts for ownership hashes.
  const emit = fn => fn.toString().replace(/\r\n/g, "\n");
  const insertion = trust ? "if (puiRepositorySkillRoots(cwd).length) return true;" : `
    ${emit(puiRepositorySkillFiles)}
    if (projectTrusted) {
      for (const { baseDir, root } of puiRepositorySkillRoots(this.cwd)) {
        addResources("skills", puiRepositorySkillFiles(root, ${matcher}),
          { ...projectMetadata, baseDir }, projectOverrides.skills, baseDir);
      }
    }`;
  return source.replace(anchor, () => `${anchor}\n${emit(puiRepositorySkillRoots)}\n${insertion}\n`);
}

module.exports = { patchRepositorySkills };
