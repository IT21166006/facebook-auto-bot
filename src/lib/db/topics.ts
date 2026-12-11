import { supabaseAdmin } from "@/lib/supabase/server";
import type { Topic } from "@/lib/types";

/**
 * Thrown when the database predates the topics feature. Installs made before
 * it shipped have no `topics` table until schema.sql is run again, and that
 * has to surface as an instruction, not a crash — the rest of the app,
 * autopilot included, keeps working without it.
 */
export class TopicsTableMissingError extends Error {
  constructor(
    message = "Your database has no topics table yet. Run supabase/schema.sql again in the Supabase SQL editor — it is safe to re-run and only adds what is missing."
  ) {
    super(message);
  }
}

// PostgREST reports an unknown table as PGRST205; Postgres itself as 42P01.
const MISSING_TABLE = new Set(["PGRST205", "42P01"]);

function raise(error: { code?: string; message: string } | null, action: string): void {
  if (!error) return;
  if (error.code && MISSING_TABLE.has(error.code)) throw new TopicsTableMissingError();
  // Column added after the first topics release — same fix as a missing table.
  if (/column .*url.* does not exist/i.test(error.message)) {
    throw new TopicsTableMissingError(
      "Your topics table needs a url column. Run supabase/schema.sql again in the Supabase SQL editor — it is safe to re-run and only adds what is missing."
    );
  }
  throw new Error(`Failed to ${action}: ${error.message}`);
}

export const MAX_TOPIC_LENGTH = 200;
export const MAX_TOPIC_URL_LENGTH = 2048;

/** Trims, collapses inner whitespace and drops a leading bullet or number. */
export function normaliseTopic(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TOPIC_LENGTH);
}

/** Accepts http(s), www., or bare domains; returns a canonical https URL or null. */
export function normaliseTopicUrl(raw: string): string | null {
  let value = raw.trim().replace(/[),.\]]+$/g, "");
  if (!value) return null;
  if (/^www\./i.test(value)) value = `https://${value}`;
  else if (!/^https?:\/\//i.test(value) && /^[a-z0-9][-a-z0-9.]+\.[a-z]{2,}([/:?]|$)/i.test(value)) {
    value = `https://${value}`;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname.includes(".")) return null;
    return parsed.toString().slice(0, MAX_TOPIC_URL_LENGTH);
  } catch {
    return null;
  }
}

/**
 * One pasted line → topic text + optional URL.
 *
 * Formats that work:
 * - `Instagram Reels ideas`
 * - `Summer sale:https://example.com/sale`
 * - `Summer sale: https://example.com/sale`
 * - `Summer sale:www.example.com/sale`
 * - `Summer sale:example.com/sale`
 *
 * The URL is taken from the last `:` that is followed by something URL-shaped,
 * so titles that contain a colon still work (`10 tips: growth:https://…`).
 */
export function parseTopicLine(raw: string): { text: string; url: string | null } {
  const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();
  if (!line) return { text: "", url: null };

  const withScheme = line.match(/^(.*?):\s*((?:https?:\/\/|www\.)\S+)$/i);
  if (withScheme) {
    return {
      text: normaliseTopic(withScheme[1]),
      url: normaliseTopicUrl(withScheme[2]),
    };
  }

  const bareDomain = line.match(
    /^(.*?):\s*([a-z0-9][-a-z0-9.]+\.[a-z]{2,}(?:\/[^\s]*)?)$/i
  );
  if (bareDomain) {
    return {
      text: normaliseTopic(bareDomain[1]),
      url: normaliseTopicUrl(bareDomain[2]),
    };
  }

  return { text: normaliseTopic(line), url: null };
}

export async function listTopics(): Promise<Topic[]> {
  const { data, error } = await supabaseAdmin()
    .from("topics")
    .select("*")
    .order("created_at", { ascending: true });
  raise(error, "list topics");
  return ((data ?? []) as Topic[]).map((t) => ({ ...t, url: t.url ?? null }));
}

/**
 * Adds topics, skipping blanks and anything already present. Matching is
 * case-insensitive, both within the pasted batch and against the stored list,
 * so pasting the same list twice changes nothing. Lines may be `title:url`.
 */
export async function addTopics(rawTexts: string[]): Promise<{ added: number; skipped: number }> {
  const existing = new Map(
    (await listTopics()).map((t) => [t.text.toLowerCase(), t] as const)
  );

  const fresh: { text: string; url: string | null }[] = [];
  let skipped = 0;

  for (const raw of rawTexts) {
    const { text, url } = parseTopicLine(raw);
    if (!text) continue;
    const key = text.toLowerCase();
    const prior = existing.get(key);
    if (prior) {
      // Same title again: refresh the URL if this paste brought a new one.
      if (url && url !== (prior.url ?? null)) {
        const { error } = await supabaseAdmin()
          .from("topics")
          .update({ url })
          .eq("id", prior.id);
        raise(error, "update topic url");
        prior.url = url;
      }
      skipped++;
      continue;
    }
    existing.set(key, {
      id: "",
      text,
      url,
      enabled: true,
      use_count: 0,
      last_used_at: null,
      created_at: "",
    });
    fresh.push({ text, url });
  }

  if (fresh.length > 0) {
    const { error } = await supabaseAdmin().from("topics").insert(fresh);
    raise(error, "add topics");
  }

  return { added: fresh.length, skipped };
}

export async function updateTopic(
  id: string,
  patch: Partial<Pick<Topic, "enabled" | "text" | "url">>
): Promise<Topic> {
  const { data, error } = await supabaseAdmin()
    .from("topics")
    .update(patch)
    .eq("id", id)
    .select()
    .single();
  raise(error, "update topic");
  return data as Topic;
}

export async function deleteTopic(id: string): Promise<void> {
  const { error } = await supabaseAdmin().from("topics").delete().eq("id", id);
  raise(error, "delete topic");
}

/**
 * The enabled topic autopilot would take next: never-used ones first in the
 * order they were added, then whichever was used longest ago. That covers the
 * whole list before anything repeats, and "next up" stays predictable enough
 * to show on screen.
 */
export async function nextTopic(): Promise<Topic | null> {
  const { data, error } = await supabaseAdmin()
    .from("topics")
    .select("*")
    .eq("enabled", true)
    .order("last_used_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true })
    .limit(1);
  raise(error, "choose a topic");
  const row = (data ?? [])[0] as Topic | undefined;
  return row ? { ...row, url: row.url ?? null } : null;
}

export async function markTopicUsed(topic: Topic): Promise<void> {
  const { error } = await supabaseAdmin()
    .from("topics")
    .update({ use_count: topic.use_count + 1, last_used_at: new Date().toISOString() })
    .eq("id", topic.id);
  raise(error, "record topic use");
}
