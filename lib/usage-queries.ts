import "server-only";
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
  const [perFeature, count] = await Promise.all([
    db.ai_usage.aggregate([{ $match: { created_at: { $gte: monthStart } } }, { $group: { _id: "$feature", n: { $sum: 1 } } }]).toArray(),
    db.ai_usage.countDocuments({ created_at: { $gte: dayAgo } }),
  ]);
  const byGroup = new Map<string, number>();
  let calls = 0;
  for (const r of perFeature) {
    const name = group(String(r._id));
    byGroup.set(name, (byGroup.get(name) ?? 0) + (r.n as number));
    calls += r.n as number;
  }
  return {
    calls,
    today: count,
    dailyLimit: DAILY_LIMIT,
    groups: [...byGroup.entries()].map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls),
  };
}
