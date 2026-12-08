import { AdminError, accountGet, credentials, type Credential } from "./admin";
import { insertReading } from "./db";

const FRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";

type Grant = {
  id: string;
  label: string;
  resets_total: number;
  resets_left: number;
  starts_at: string | null;
  ends_at: string | null;
  clears: string[];
  percent_used: Record<string, number>;
  paused: boolean;
  usable_now: boolean;
  unavailable_reason: string | null;
};
type Window = { utilization: number; resets_at: string } | null;
type Usage = {
  five_hour: Window;
  seven_day: Window;
  cedar_ember: {
    eligible: boolean;
    ineligible_reason: string | null;
    grants: Grant[];
    next_grant_id: string | null;
    cooldown_until: string | null;
  } | null;
  limits: { kind: string; scope: { model: { display_name: string } | null } | null }[];
};

export type Resets =
  | { email: string; error: string }
  | {
      email: string;
      eligible: boolean;
      ineligible_reason: string | null;
      cooldown_until: string | null;
      next_grant_id: string | null;
      grants: Grant[];
      scoped: string | null;
    };

async function userAgent() {
  const res = await fetch("https://registry.npmjs.org/@anthropic-ai/claude-code/latest");
  if (!res.ok) throw new Error(`npm registry answered ${res.status} for Claude Code's version`);
  const { version } = (await res.json()) as { version: string };
  return `claude-cli/${version} (external, cli)`;
}

const used = (w: Window) => (w ? w.utilization / 100 : null);
const resetAt = (w: Window) => (w ? Date.parse(w.resets_at) : null);

async function read(email: string, authIndex: string): Promise<Resets> {
  const usage = await accountGet<Usage>(authIndex, USAGE_URL, {
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": await userAgent(),
  });
  const { five_hour: h5, seven_day: d7 } = usage;
  if (h5 || d7)
    insertReading.run({ account: email, ts: Date.now(), u5: used(h5), r5: resetAt(h5), s5: null, u7: used(d7), r7: resetAt(d7), s7: null });
  const c = usage.cedar_ember;
  if (!c) return { email, error: "Anthropic sent no reset credits" };
  return {
    email,
    eligible: c.eligible,
    ineligible_reason: c.ineligible_reason,
    cooldown_until: c.cooldown_until,
    next_grant_id: c.next_grant_id,
    grants: c.grants,
    scoped: usage.limits.find((l) => l.kind === "weekly_scoped")?.scope?.model?.display_name ?? null,
  };
}

type Entry = { next: number; asked: Promise<Resets>; value: Promise<Resets> };
const cache = new Map<string, Entry>();

function ask({ email, auth_index }: Credential) {
  const prev = cache.get(email!);
  const asked = read(email!, auth_index);
  const entry: Entry = {
    next: Infinity,
    asked,
    value: asked.then(
      (value) => ((entry.next = Date.now() + FRESH_MS), value),
      async (e: Error) => {
        entry.next = Date.now() + RETRY_MS;
        console.error(`resets for ${email}: ${e.message}`);
        const last = prev && (await prev.value);
        return last && !("error" in last) ? last : { email: email!, error: e.message };
      },
    ),
  };
  cache.set(email!, entry);
  return entry;
}

export async function resets(): Promise<Resets[]> {
  const claude = (await credentials()).filter((c) => c.provider === "claude" && c.email);
  return Promise.all(claude.map((c) => {
    const hit = cache.get(c.email!);
    return (hit && Date.now() < hit.next ? hit : ask(c)).value;
  }));
}

export async function refresh(id: string) {
  const c = (await credentials()).find((c) => c.name === id);
  if (!c?.email) throw new AdminError(404, `no account ${id}`);
  await ask(c).asked;
}
