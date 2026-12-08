import { Glob } from "bun";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, relative, sep } from "node:path";

const HOME = homedir();
const TRANSCRIPTS = process.env.PROXDASH_TRANSCRIPTS ?? `${HOME}/.claude-hub/projects`;
const known = new Map<string, string>();

export const hasTranscripts = () => existsSync(TRANSCRIPTS);

export async function projectOf(sessionId: string): Promise<string | null> {
  if (!hasTranscripts()) return null;
  const hit = known.get(sessionId);
  if (hit) return hit;
  for await (const path of new Glob(`*/${sessionId}.jsonl`).scan(TRANSCRIPTS)) {
    const cwd = await cwdOf(`${TRANSCRIPTS}/${path}`);
    if (!cwd) return null;
    const name = project(cwd);
    known.set(sessionId, name);
    return name;
  }
  return null;
}

async function cwdOf(path: string) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of Bun.file(path).stream()) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      const m = line.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (m) return JSON.parse(`"${m[1]}"`) as string;
    }
  }
  return null;
}

export function project(cwd: string): string {
  for (let folder = cwd; ; folder = dirname(folder)) {
    const git = `${folder}/.git`;
    if (existsSync(git)) {
      if (statSync(git).isDirectory()) return basename(folder);
      const gitdir = readFileSync(git, "utf8").replace(/^gitdir:/, "").trim();
      return gitdir.includes("/.git/worktrees/") ? basename(gitdir.split("/.git/worktrees/")[0]!) : basename(folder);
    }
    if (folder === HOME || folder === dirname(folder)) break;
  }
  const rel = relative(HOME, cwd);
  if (rel.startsWith("..")) return basename(cwd) || "/";
  const parts = rel ? rel.split(sep) : [];
  if (parts.length === 0) return "home";
  if (parts[0] === ".t3" && parts[1] === "worktrees" && parts[2]) return parts[2];
  if (parts[0] === ".t3" && parts[1] === "scratch") return "scratch";
  return basename(cwd);
}

export type Usage = { input: number; output: number; cache_read: number; cache_write: number };
const usageKey = (u: Usage) => `${u.input}:${u.output}:${u.cache_read}:${u.cache_write}`;
const parsed = new Map<string, { size: number; keys: Set<string> }>();

export async function subagents(since: number) {
  if (!hasTranscripts()) return () => null;
  const recent: { file: string; mtime: number; parent: string }[] = [];
  for await (const path of new Glob("*/*/subagents/agent-*.jsonl").scan(TRANSCRIPTS)) {
    const file = `${TRANSCRIPTS}/${path}`;
    const { size, mtimeMs } = statSync(file);
    if (mtimeMs < since) continue;
    recent.push({ file, mtime: mtimeMs, parent: path.split("/")[1]! });
    if (parsed.get(file)?.size !== size) parsed.set(file, { size, keys: await usageKeys(file) });
  }
  return (u: Usage, ts: number) => {
    const key = usageKey(u);
    return recent.find((f) => f.mtime >= ts && parsed.get(f.file)!.keys.has(key))?.parent ?? null;
  };
}

async function usageKeys(file: string) {
  const keys = new Set<string>();
  for (const line of (await Bun.file(file).text()).split("\n")) {
    if (!line.includes('"usage"')) continue;
    const u = JSON.parse(line).message?.usage;
    if (u) keys.add(usageKey({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 }));
  }
  return keys;
}
