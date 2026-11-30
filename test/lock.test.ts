import { test, expect, beforeEach, afterEach } from "bun:test";
import { access, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string;
let workspace: string;
const cli = join(import.meta.dir, "../src/cli.ts");
const env = () => ({ ...process.env, HOME: root, XDG_CONFIG_HOME: root, SKILLBOX_WORKSPACE: workspace, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });
async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdout: "pipe", stderr: "pipe", env: env() });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
}
async function run(...args: string[]) {
  const proc = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe", env: env() });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "skb-lock-")); workspace = join(root, "workspace"); await mkdir(workspace); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("lock and restore pinned repos and user links without touching conflicts", async () => {
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  await mkdir(join(source, "skills", "sample"), { recursive: true });
  await writeFile(join(source, "skills", "sample", "SKILL.md"), "# sample\n");
  await git(source, "init", "-q", "-b", "main");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "initial");
  await git(root, "clone", "--bare", source, origin);
  await git(root, "clone", origin, join(workspace, "external"));
  const pinned = await git(join(workspace, "external"), "rev-parse", "HEAD");
  expect((await run("always", "sample")).code).toBe(0);
  const foreign = join(root, "foreign");
  await mkdir(foreign);
  const claude = join(root, ".claude", "skills");
  const gajae = join(root, ".gjc", "agent", "skills");
  await mkdir(gajae, { recursive: true });
  await symlink(foreign, join(claude, "foreign"));
  await mkdir(join(gajae, "correct"));
  await writeFile(join(claude, ".DS_Store"), "ignored");
  const output = await run("lock");
  expect(output.code).toBe(0);
  const lock = JSON.parse(output.out);
  expect(lock.repos).toEqual([{ name: "external", url: origin, commit: pinned, class: "external" }]);
  expect(lock.links).toContainEqual({ agent: "claude", name: "sample", kind: "skill", ref: "external:sample" });
  expect(lock.links).toContainEqual({ agent: "claude", name: "foreign", kind: "link", source: "~/foreign" });
  expect(lock.links).toContainEqual({ agent: "gajae", name: "correct", kind: "dir" });
  expect(lock.links.some((link: { name: string }) => link.name === ".DS_Store")).toBe(false);
  expect((await run("lock", "--write")).code).toBe(0);
  expect((await run("lock", "--check")).code).toBe(0);
  await mkdir(join(gajae, "extra"));
  expect((await run("lock", "--check")).code).toBe(1);
  await rm(join(gajae, "extra"), { recursive: true });
  await writeFile(join(source, "new"), "new");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "advance");
  await git(source, "push", origin, "main");
  await rm(join(workspace, "external"), { recursive: true });
  await rm(claude, { recursive: true });
  await rm(join(root, ".agents"), { recursive: true, force: true });
  await rm(join(gajae, "correct"), { recursive: true });
  const dry = await run("restore");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("clone  external");
  expect(dry.out).toContain("manual  gajae correct");
  expect(await access(join(workspace, "external")).then(() => true, () => false)).toBe(false);
  expect(await access(claude).then(() => true, () => false)).toBe(false);
  const restored = await run("restore", "--write");
  expect(restored.code).toBe(0);
  expect(await git(join(workspace, "external"), "rev-parse", "HEAD")).toBe(pinned);
  expect(await git(join(workspace, "external"), "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/main");
  expect(await readlink(join(claude, "sample"))).toContain("external/skills/sample");
  expect(await readlink(join(claude, "foreign"))).toBe(foreign);
  await rm(join(claude, "sample"));
  await mkdir(join(claude, "sample"));
  const conflict = await run("restore", "--write");
  expect(conflict.code).toBe(1);
  expect(conflict.out).toContain("conflict  claude sample");
  expect((await lstat(join(claude, "sample"))).isDirectory()).toBe(true);
});

test("lock refuses unpushed commits and leaves existing lock untouched", async () => {
  const repo = join(workspace, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "file"), "a");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "initial");
  await git(repo, "remote", "add", "origin", "https://example.invalid/repo.git");
  await git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  await writeFile(join(workspace, "skills.lock.json"), "previous\n");
  await writeFile(join(repo, "file"), "b");
  await git(repo, "commit", "-qam", "local");
  const result = await run("lock", "--write");
  expect(result.code).toBe(2);
  expect(result.err).toContain("repo: HEAD is not contained");
  expect(await readFile(join(workspace, "skills.lock.json"), "utf8")).toBe("previous\n");
});

test("lock skips linked worktrees and directories containing them", async () => {
  const repo = join(root, "source");
  await mkdir(repo);
  await git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "file"), "a");
  await git(repo, "add", ".");
  await git(repo, "commit", "-qm", "initial");
  await git(repo, "worktree", "add", "-q", "-b", "other", join(workspace, "linked"));
  await mkdir(join(workspace, "worktrees"));
  await git(repo, "worktree", "add", "-q", "-b", "nested", join(workspace, "worktrees", "nested"));
  const result = await run("lock", "--write");
  expect(result.code).toBe(0);
  expect(JSON.parse(await readFile(join(workspace, "skills.lock.json"), "utf8")).repos).toEqual([]);
  const { scanWorkspace } = await import("../src/core/scan.ts");
  expect((await scanWorkspace(workspace, { includeEmpty: true })).map((r) => r.name)).toEqual([]);
  expect((await run("doctor")).out).not.toContain("unbacked");
});

test("portableUrl turns GitHub SSH remotes into HTTPS and leaves others alone", async () => {
  const { portableUrl } = await import("../src/core/lock.ts");
  expect(portableUrl("git@github.com:chlee1001/skillbox.git")).toBe("https://github.com/chlee1001/skillbox.git");
  expect(portableUrl("ssh://git@github.com/phuryn/pm-skills")).toBe("https://github.com/phuryn/pm-skills.git");
  expect(portableUrl("https://github.com/o/r")).toBe("https://github.com/o/r");
  expect(portableUrl("git@gitlab.com:o/r.git")).toBe("git@gitlab.com:o/r.git");
});

test("a link source next to the workspace is locked relative to it and restored from the new location", async () => {
  const { realpath } = await import("node:fs/promises");
  const base = await realpath(root);
  const tool = join(base, "tools", "wiki", "skills", "setup");
  await mkdir(tool, { recursive: true });
  const gjc = join(root, ".gjc", "agent", "skills");
  await mkdir(gjc, { recursive: true });
  await symlink(tool, join(gjc, "setup"));
  expect((await run("lock", "--write")).code).toBe(0);
  const lock = JSON.parse(await readFile(join(workspace, "skills.lock.json"), "utf8"));
  expect(lock.links).toContainEqual({ agent: "gajae", name: "setup", kind: "link", source: "../tools/wiki/skills/setup" });
  await rm(join(gjc, "setup"));
  const restored = await run("restore", "--write");
  expect(restored.code).toBe(0);
  expect(await readlink(join(gjc, "setup"))).toBe(tool);
});
