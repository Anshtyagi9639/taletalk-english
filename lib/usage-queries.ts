import "server-only";
import { count, gte } from "drizzle-orm";
import { requireUserDb } from "@/lib/session";

/** Our own daily AI limit (same as LIMITS.perDay in lib/ai.ts). */
const DAILY_LIMIT = 1500;

const FEATURE_GROUPS: [RegExp, string][] = [
  [/voice$|^speak\.check|^check\.stt/, "Speech-to-text"],
  [/^reader\./, "Reader help"],
  [/^talk\./, "Talk with Alex"],
  [/^friend\./, "Talk to a Friend"],
  [/^watch\./, "Watch & Read"],
  [/^practice\.|^grammar/, "Practice tools"],
  [/^interview\./, "Interview"],
  [/^story\.|^photo\./, "Stories & book photos"],
  [/^speak\./, "Speak"],
  [/^check\./, "AI check"],
];

function group(feature: string) {
  return FEATURE_GROUPS.find(([re]) => re.test(feature))?.[1] ?? "Other";
}

/** AI requests this month (my time zone) and in the last 24 hours. */
export async function getAiUsageThisMonth(today: string) {
  const db = await requireUserDb();
  const monthStart = new Date(`${today.slice(0, 8)}01T00:00:00Z`);
  const dayAgo = new Date(Date.now() - 86_400_000);
  const t = db.ai_usage.t;
  const [perFeature, lastDay] = await Promise.all([
    db.ai_usage.select({ feature: t.feature, n: count() }, { where: gte(t.created_at, monthStart), groupBy: [t.feature] }),
    db.ai_usage.count(gte(t.created_at, dayAgo)),
  ]);
  const byGroup = new Map<string, number>();
  let calls = 0;
  for (const r of perFeature) {
    const name = group(String(r.feature));
    byGroup.set(name, (byGroup.get(name) ?? 0) + Number(r.n));
    calls += Number(r.n);
  }
  return {
    calls,
    today: lastDay,
    dailyLimit: DAILY_LIMIT,
    groups: [...byGroup.entries()].map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls),
  };
}
