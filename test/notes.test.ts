import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root: string;
let workspace: string;
const cli = join(import.meta.dir, "../src/cli.ts");
async function run(...args: string[]) {
  const proc = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root, SKILLBOX_WORKSPACE: workspace, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skb-notes-"));
  workspace = join(root, "workspace");
  await mkdir(join(workspace, "repo", "sample"), { recursive: true });
  await writeFile(join(workspace, "repo", "sample", "SKILL.md"), "# sample\n");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("notes roundtrip through workspace file and list JSON", async () => {
  expect((await run("note", "sample", "한 줄 메모")).code).toBe(0);
  expect(await readFile(join(workspace, ".skillboxnotes"), "utf8")).toBe("repo:sample\t한 줄 메모\n");
  const list = await run("list", "--json");
  expect(JSON.parse(list.out).repos[0].skills[0].note).toBe("한 줄 메모");
  expect((await run("note", "sample", "bad\tvalue")).code).toBe(2);
  expect((await run("note", "sample", "--off")).code).toBe(0);
  expect(await readFile(join(workspace, ".skillboxnotes"), "utf8")).toBe("");
});
