import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function readNotes(workspace: string): Promise<Record<string, string>> {
  const text = await readFile(join(workspace, ".skillboxnotes"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const notes: Record<string, string> = Object.create(null);
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const tab = line.indexOf("\t");
    if (tab > 0) notes[line.slice(0, tab)] = line.slice(tab + 1);
  }
  return notes;
}

export async function writeNotes(workspace: string, notes: Record<string, string>): Promise<void> {
  const entries = Object.entries(notes).sort(([a], [b]) => a.localeCompare(b));
  if (entries.some(([ref, note]) => /[\t\r\n]/.test(ref) || /[\t\r\n]/.test(note))) {
    throw new Error("notes and refs cannot contain tabs or newlines");
  }
  await writeFile(join(workspace, ".skillboxnotes"), entries.map(([ref, note]) => `${ref}\t${note}\n`).join(""));
}
