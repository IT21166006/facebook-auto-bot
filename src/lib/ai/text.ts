import { usableProviders } from "@/lib/db/providers";
import { generateWith } from "@/lib/ai/providers";
import type { ContentProvider, GeneratedContent } from "@/lib/types";

/**
 * Facebook copy, written by whichever services the owner has set up on the
 * Providers screen, tried in the order they chose until one returns usable
 * JSON.
 *
 * If every one fails the caller still gets a postable draft from a
 * deterministic template, but the result says so via `provider`: silently
 * shipping template copy as if it were AI copy is worse than an honest
 * warning.
 */

const SYSTEM_PROMPT = `You are an expert Facebook Page copywriter. Given a topic, write a single
high-performing Facebook photo post in strict JSON with this exact shape and nothing else:
{"title": string, "description": string, "hashtags": string[]}

The three parts are joined into one caption, in that order, so they must read as
one post rather than three fragments.

Rules:
- title: the opening hook, <= 80 characters. Conversational, scroll-stopping, specific. At most one emoji. No hashtags.
- description: 2-4 short sentences, <= 400 characters, written to be read on a phone. Plain language, no marketing cliches. End with a question or a soft call to action that invites comments, since engagement drives Facebook reach.
- hashtags: 3 to 5 short, highly relevant hashtags, lowercase, no "#" symbol, no spaces. Facebook rewards a few precise tags, not a wall of them.
- Output ONLY the JSON object. No markdown fences, no commentary.`;

function extractJson(text: string): unknown {
  const cleaned = text
    .replace(/```(?:json)?\s*/gi, "")
    .replace(/```/g, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("No JSON object in response");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function asStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map((h) => String(h ?? "").trim()).filter(Boolean);
  return items.length ? items : null;
}

function parseContent(raw: string): GeneratedContent {
  const parsed = extractJson(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("Malformed generation payload");
  const o = parsed as Record<string, unknown>;

  const title = typeof o.title === "string" ? o.title.trim() : "";
  const description =
    typeof o.description === "string"
      ? o.description.trim()
      : typeof o.body === "string"
        ? o.body.trim()
        : typeof o.caption === "string"
          ? o.caption.trim()
          : "";
  const hashtags =
    asStringList(o.hashtags) ?? asStringList(o.tags) ?? asStringList(o.hashtag) ?? [];

  if (!title || !description) {
    throw new Error("Malformed generation payload");
  }

  return {
    title,
    description,
    hashtags: hashtags.map((h) => h.replace(/^#/, "").trim()).filter(Boolean).slice(0, 8),
  };
}

function template(topic: string): GeneratedContent {
  const clean = topic.trim();
  const words = clean.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  return {
    title: `${clean} — worth a look today`,
    description: `We put together a few ideas around ${clean.toLowerCase()}. Simple things you can actually try this week. Which one would you start with?`,
    hashtags: [...new Set(words)].concat(["ideas"]).slice(0, 5),
  };
}

export async function generateContent(topic: string): Promise<GeneratedContent> {
  const providers = await usableProviders("text");

  if (providers.length === 0) {
    return {
      ...template(topic),
      provider: "template",
      providerError:
        "No AI writer is set up. Add a key on the Providers screen — Groq and Gemini are free.",
    };
  }

  const failures: string[] = [];
  for (const provider of providers) {
    try {
      const raw = await generateWith(provider, SYSTEM_PROMPT, `Topic: ${topic}`);
      return { ...parseContent(raw), provider: provider.spec.id as ContentProvider };
    } catch (err) {
      failures.push(`${provider.spec.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.warn("[generateContent] every provider failed:", failures.join(" | "));
  return { ...template(topic), provider: "template", providerError: failures[0] };
}
