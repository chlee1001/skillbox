import { lstat, mkdir, readFile, readlink, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AGENTS, resolveTarget } from "./config.ts";
import { classifyRepos } from "./classify.ts";
import { git, gitClone } from "./git.ts";
import { installSkill, statusOfTarget } from "./link.ts";
import { skillRef } from "./report.ts";
import { scanWorkspace } from "./scan.ts";
import { pathExists, resolveReal } from "./util.ts";
import type { Config, RepoClass, Skill } from "./types.ts";

type AgentName = "claude" | "codex" | "gajae";
export interface LockRepo { name: string; url: string; commit: string; class: RepoClass }
export type LockLink =
  | { agent: AgentName; name: string; kind: "skill"; ref: string }
  | { agent: AgentName; name: string; kind: "link"; source: string }
  | { agent: AgentName; name: string; kind: "dir" };
export interface SkillLock { schema: 1; repos: LockRepo[]; links: LockLink[] }
export type RestoreStep =
  | { kind: "clone" | "repo-ok"; repo: LockRepo }
  | { kind: "repo-differs"; repo: LockRepo; head: string }
  | { kind: "link" | "link-ok" | "manual"; link: LockLink }
  | { kind: "conflict" | "missing"; link: LockLink; detail: string };

function shortHome(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + sep) ? "~" + path.slice(home.length) : path;
}
function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}
// The workspace's parent (e.g. an umbrella repo holding skills/ next to tools/) can live at a
// different path on another machine, so sources under it are written relative to the workspace.
function portableSource(path: string, workspace: string): string {
  return path.startsWith(dirname(workspace) + sep) ? relative(workspace, path) : shortHome(path);
}
function resolveSource(source: string, workspace: string): string {
  return source.startsWith("../") ? resolve(workspace, source) : expandHome(source);
}
// A lock is restored on other machines, which may have HTTPS credentials (gh) but no SSH key.
// scp-style and ssh:// GitHub remotes become their HTTPS form; other remotes stay as written.
export function portableUrl(url: string): string {
  const m = url.match(/^(?:ssh:\/\/)?git@github\.com[:/](.+?)(?:\.git)?\/?$/);
  return m ? `https://github.com/${m[1]}.git` : url;
}
function safeName(name: unknown): name is string {
  return typeof name === "string" && name !== "." && name !== ".." && !name.startsWith(".") && basename(name) === name && !name.includes("\\");
}
async function skillsByRef(cfg: Config): Promise<Map<string, Skill>> {
  const repos = await scanWorkspace(cfg.workspace, { ignore: cfg.ignore, includeEmpty: true });
  return new Map(repos.flatMap((repo) => repo.skills.map((skill) => [skillRef(skill, repo), skill] as const)));
}

export async function generateLock(cfg: Config): Promise<{ lock: SkillLock; errors: string[] }> {
  const scanned = await scanWorkspace(cfg.workspace, { ignore: cfg.ignore, includeEmpty: true });
  const repos = [];
  for (const repo of scanned.filter((item) => item.isGit)) {
    const gitDir = await git(repo.path, ["rev-parse", "--git-dir"]);
    const commonDir = await git(repo.path, ["rev-parse", "--git-common-dir"]);
    if (!gitDir.ok || !commonDir.ok || await resolveReal(resolve(repo.path, gitDir.out)) === await resolveReal(resolve(repo.path, commonDir.out))) repos.push(repo);
  }
  await classifyRepos(repos, cfg.workspace, cfg.ownedOwners);
  const locked: LockRepo[] = [];
  const errors: string[] = [];
  for (const repo of repos) {
    const head = await git(repo.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!repo.remote || !head.ok) {
      errors.push(`${repo.name}: ${!repo.remote ? "no origin remote" : "cannot read HEAD"}`);
      continue;
    }
    const branches = await git(repo.path, ["branch", "-r", "--contains", head.out]);
    if (!branches.ok || !branches.out) errors.push(`${repo.name}: HEAD is not contained in a remote-tracking branch`);
    locked.push({ name: repo.name, url: portableUrl(repo.remote), commit: head.out, class: repo.class! });
  }
  const sources = new Map<string, string>();
  for (const repo of scanned) for (const skill of repo.skills) sources.set(await resolveReal(skill.src), skillRef(skill, repo));
  const links: LockLink[] = [];
  for (const agent of Object.keys(AGENTS) as AgentName[]) {
    const target = resolveTarget("--user", cfg, agent);
    for (const entry of await statusOfTarget(target, cfg.workspace)) {
      if (entry.name.startsWith(".")) continue;
      const st = await lstat(entry.path);
      if (st.isDirectory()) links.push({ agent, name: entry.name, kind: "dir" });
      else if (st.isSymbolicLink()) {
        if (entry.health.kind === "foreign-link") links.push({ agent, name: entry.name, kind: "link", source: portableSource(entry.health.target, cfg.workspace) });
        else if (entry.health.kind === "ok" || entry.health.kind === "broken") {
          const ref = sources.get(await resolveReal(entry.health.target));
          if (ref) links.push({ agent, name: entry.name, kind: "skill", ref });
          else errors.push(`${agent}/${entry.name}: workspace link does not match a scanned skill`);
        }
      }
    }
  }
  locked.sort((a, b) => a.name.localeCompare(b.name));
  links.sort((a, b) => a.agent.localeCompare(b.agent) || a.name.localeCompare(b.name));
  return { lock: { schema: 1, repos: locked, links }, errors };
}

export function lockText(lock: SkillLock): string { return JSON.stringify(lock, null, 2) + "\n"; }

export async function readLock(workspace: string): Promise<SkillLock> {
  const value = JSON.parse(await readFile(join(workspace, "skills.lock.json"), "utf8"));
  if (!value || value.schema !== 1 || !Array.isArray(value.repos) || !Array.isArray(value.links)) throw new Error("invalid lock schema");
  const names = new Set<string>();
  for (const repo of value.repos) {
    if (!repo || !safeName(repo.name) || names.has(repo.name) || typeof repo.url !== "string" || !repo.url || repo.url.startsWith("-") || !/^[0-9a-f]{40,64}$/.test(repo.commit) || !["owned", "external"].includes(repo.class)) throw new Error("invalid lock repo");
    names.add(repo.name);
  }
  const slots = new Set<string>();
  for (const link of value.links) {
    if (!link || typeof link !== "object") throw new Error("invalid lock link");
    const slot = `${link.agent}/${link.name}`;
    if (!Object.hasOwn(AGENTS, link.agent) || !safeName(link.name) || slots.has(slot) || !(link.kind === "dir" || (link.kind === "skill" && typeof link.ref === "string" && link.ref.includes(":")) || (link.kind === "link" && typeof link.source === "string" && (isAbsolute(link.source) || link.source === "~" || link.source.startsWith("~/") || link.source.startsWith("../"))))) throw new Error("invalid lock link");
    slots.add(slot);
  }
  return value as SkillLock;
}

export async function planRestore(cfg: Config, lock: SkillLock): Promise<RestoreStep[]> {
  const steps: RestoreStep[] = [];
  const clones = new Set<string>();
  for (const repo of lock.repos) {
    const dest = join(cfg.workspace, repo.name);
    const exists = await lstat(dest).then(() => true, () => false);
    if (!exists) { steps.push({ kind: "clone", repo }); clones.add(repo.name); continue; }
    const top = await git(dest, ["rev-parse", "--show-toplevel"]);
    const head = await git(dest, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!top.ok || await resolveReal(top.out) !== await resolveReal(dest) || !head.ok) steps.push({ kind: "repo-differs", repo, head: "not a git repository" });
    else if (head.out === repo.commit) steps.push({ kind: "repo-ok", repo });
    else steps.push({ kind: "repo-differs", repo, head: head.out });
  }
  const skills = await skillsByRef(cfg);
  for (const link of lock.links) {
    if (link.kind === "dir") { steps.push({ kind: "manual", link }); continue; }
    const dest = join(resolveTarget("--user", cfg, link.agent).skillsDir, link.name);
    const st = await lstat(dest).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    const skill = link.kind === "skill" ? skills.get(link.ref) : undefined;
    const source = link.kind === "link" ? resolveSource(link.source, cfg.workspace) : skill?.src;
    if (st) {
      if (st.isSymbolicLink() && source && await resolveReal(resolve(join(dest, ".."), await readlink(dest))) === await resolveReal(source)) steps.push({ kind: "link-ok", link });
      else steps.push({ kind: "conflict", link, detail: "slot occupied" });
    } else if (source && await pathExists(source)) steps.push({ kind: "link", link });
    else if (link.kind === "skill" && clones.has(link.ref.split(":")[0])) steps.push({ kind: "link", link });
    else steps.push({ kind: "missing", link, detail: link.kind === "skill" ? `unknown ref ${link.ref}` : `source absent ${link.source}` });
  }
  return steps;
}

export async function executeRestore(cfg: Config, steps: RestoreStep[], write: boolean): Promise<{ lines: string[]; failed: boolean }> {
  const lines: string[] = [];
  let failed = false;
  let skills: Map<string, Skill> | undefined;
  for (const step of steps) {
    const subject = "repo" in step ? step.repo.name : `${step.link.agent} ${step.link.name}`;
    try {
      switch (step.kind) {
        case "clone": {
          if (write) {
            const dest = join(cfg.workspace, step.repo.name);
            const result = await gitClone(step.repo.url, dest);
            if (!result.ok) throw new Error(result.out);
            const commit = await git(dest, ["cat-file", "-e", `${step.repo.commit}^{commit}`]);
            if (!commit.ok) throw new Error(`locked commit ${step.repo.commit} is unavailable; clone left at origin HEAD`);
            const reset = await git(dest, ["reset", "--hard", step.repo.commit]);
            if (!reset.ok) throw new Error(reset.out);
          }
          lines.push(`clone  ${subject}`); break;
        }
        case "repo-ok": case "link-ok": lines.push(`${step.kind}  ${subject}`); break;
        case "repo-differs": failed = true; lines.push(`repo-differs  ${subject}  ${step.head}`); break;
        case "conflict": case "missing": failed = true; lines.push(`${step.kind}  ${subject}  ${step.detail}`); break;
        case "manual": lines.push(`manual  ${subject} (real dir — installed by its owner)`); break;
        case "link": {
          if (write) {
            const link = step.link;
            const target = resolveTarget("--user", cfg, link.agent);
            if (link.kind === "skill") {
              skills ??= await skillsByRef(cfg);
              const skill = skills.get(link.ref);
              if (!skill) throw new Error(`unknown ref ${link.ref}`);
              const result = await installSkill({ ...skill, name: link.name }, target, cfg.workspace, { stamp: "" });
              if (result.action === "skipped") throw new Error(result.reason);
            } else if (link.kind === "link") {
              const source = resolveSource(link.source, cfg.workspace);
              if (!await pathExists(source)) throw new Error(`source absent ${link.source}`);
              await mkdir(target.skillsDir, { recursive: true });
              await symlink(source, join(target.skillsDir, link.name));
            }
          }
          lines.push(`link  ${subject}`); break;
        }
      }
    } catch (error) {
      failed = true;
      lines.push(`error  ${subject}  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { lines, failed };
}
