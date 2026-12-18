const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { patchRepositorySkills } = require("../lib/pui-repository-skills");

function runtime(cli, addIgnoreRules = () => {}) {
  const source = cli
    ? 'for(let agentsSkillsDir of []){addResources("skills",collectAutoSkillEntries(agentsSkillsDir,"agents"),agentsMetadata,projectOverrides.skills,agentsBaseDir)}'
    : 'for (const agentsSkillsDir of []) {\n            addResources("skills", collectAutoSkillEntries(agentsSkillsDir, "agents"), agentsMetadata, projectOverrides.skills, agentsBaseDir);\n        }';
  const hook = cli ? "function hasTrustRequiringProjectResources(cwd){" : "export function hasTrustRequiringProjectResources(cwd) {";
  const trust = patchRepositorySkills(hook + "return false;}", "trust").replace("export ", "");
  const discovery = patchRepositorySkills(source, "discovery");
  const check = new Function(trust + ";return hasTrustRequiringProjectResources")();
  const load = new Function("projectTrusted", "addResources", "projectOverrides", "addIgnoreRules", `
    const projectMetadata = {scope:"project"}, IGNORE_FILE_NAMES=[".gitignore", ".ignore", ".fdignore"];
    const ignore=()=>({ignores: name=>name.startsWith("ignored/")}), import_ignore={default:ignore};
    ${discovery}
  `);
  return { check, entries(cwd, trusted = true) {
    const result = [];
    const skills = ["!skills/private/**"];
    load.call({cwd}, trusted, (type, paths, metadata, overrides, baseDir) => {
      assert.equal(type, "skills");
      assert.equal(metadata.scope, "project");
      assert.equal(metadata.baseDir, baseDir);
      assert.equal(overrides, skills);
      result.push(...paths);
    }, {skills}, addIgnoreRules);
    return result;
  }};
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pui-repo-skills-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, {recursive:true, force:true});
  });
  function write(...parts) {
    const file = path.join(home, ...parts);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, "fixture");
    return fs.realpathSync(file);
  }
  const repo = path.join(home, "project");
  const cwd = path.join(repo, "apps", "one");
  fs.mkdirSync(cwd, {recursive:true});
  return {home, repo, cwd, write};
}

for (const cli of [false,true]) {
  test(`${cli ? "CLI" : "SDK"}: trusted Git ancestors contribute SKILL.md through Pi's project filters`, t => {
    const {check, entries} = runtime(cli);
    const {repo, cwd, write} = fixture(t);
    write(".codex/skills/home/SKILL.md");
    assert.equal(check(cwd), false);
    const roots = [".claude",".github",".gemini",".codex"];
    const files = roots.map(name => write("project", name, "skills/example/SKILL.md"));
    assert.deepEqual(entries(cwd), []);
    assert.equal(check(cwd), false);
    write("project/.git");
    const nearest = write("project/apps/one/.github/skills/near/SKILL.md");
    write("project/.claude/skills/ignored/SKILL.md");
    write("project/.claude/skills/example/ref/SKILL.md");
    write("project/.claude/skills/docs/README.md");
    assert.equal(check(cwd), true);
    assert.deepEqual(entries(cwd, false), []);
    assert.deepEqual(entries(cwd), [nearest, ...files]);
    fs.mkdirSync(path.join(repo, "apps", ".git"));
    assert.deepEqual(entries(cwd), [nearest]);
  });
}

test("home Git repos and linked roots, skills and files cannot import personal skills", t => {
  const {home, repo, cwd, write} = fixture(t);
  const {check, entries} = runtime(false);
  const personal = write(".claude/skills/private/SKILL.md");
  fs.mkdirSync(path.join(home, ".git"));
  assert.equal(check(cwd), false);
  assert.deepEqual(entries(cwd), []);
  fs.symlinkSync(path.join(home, ".claude"), path.join(repo, ".claude"), "junction");
  fs.mkdirSync(path.join(repo, ".github/skills/hard"), {recursive:true});
  fs.symlinkSync(path.dirname(personal), path.join(repo, ".github/skills/junction"), "junction");
  fs.linkSync(personal, path.join(repo, ".github/skills/hard/SKILL.md"));
  assert.deepEqual(entries(cwd), []);
});

for (const name of [".ignore", ".GITIGNORE"]) {
  test(`ignore callback never reads a linked ${name} through its native lowercase path`, t => {
    const {cwd, write} = fixture(t);
    write("project/.git");
    const privateFile = write("personal.txt");
    const dir = path.dirname(write("project/.github/skills/example/SKILL.md"));
    const control = write("project/.github/skills/other/SKILL.md");
    write("project/.github/skills/other/.fdignore");
    const alias = path.join(dir, name);
    if (name === ".ignore") fs.linkSync(privateFile, alias);
    else {
      try { fs.symlinkSync(privateFile, alias, "file"); }
      catch (error) {
        if (error.code !== "EPERM") throw error;
        fs.linkSync(privateFile, alias);
      }
    }
    const reads = [];
    const {entries} = runtime(false, (_, directory) => {
      for (const file of [".gitignore", ".ignore", ".fdignore"]) {
        const target = path.join(directory, file);
        if (fs.existsSync(target)) {
          fs.readFileSync(target, "utf8");
          reads.push(target);
        }
      }
    });
    const result = entries(cwd);
    assert.deepEqual(reads, [path.join(path.dirname(control), ".fdignore")]);
    assert.ok(result.includes(control));
    if (fs.existsSync(path.join(dir, name.toLowerCase()))) assert.deepEqual(result, [control]);
  });
}

test("refuse missing and duplicated Pi anchors", () => {
  assert.throws(() => patchRepositorySkills("", "discovery"));
  const anchor = "function hasTrustRequiringProjectResources(cwd){";
  assert.throws(() => patchRepositorySkills(anchor + anchor, "trust"));
});
