/**
 * Detects requests from AI crawlers and AI agents based on the User-Agent header.
 *
 * NOTE: User-Agent is self-reported and trivially spoofed, so this only measures
 * traffic from bots that identify themselves honestly. It should be used for
 * metrics/observability, not for security decisions.
 */

export type AiTrafficCategory =
  // Crawlers collecting data to train models
  | "training"
  // Crawlers building search indexes for AI-powered search products
  | "search"
  // Fetches triggered by a user's request to an AI assistant
  | "user"
  // Self-identified AI bots that don't fit the categories above
  | "other";

export type AiTrafficMatch = {
  // Stable, bounded name suitable for use as a metrics key
  name: string;
  category: AiTrafficCategory;
};

type AiBotSignature = AiTrafficMatch & { pattern: RegExp };

// Order matters: first match wins, so more specific patterns go first
// (e.g. "ChatGPT-User" and "OAI-SearchBot" before a generic "GPT" style match).
const AI_BOTS: AiBotSignature[] = [
  // OpenAI
  { name: "GPTBot", category: "training", pattern: /GPTBot/i },
  { name: "OAI-SearchBot", category: "search", pattern: /OAI-SearchBot/i },
  { name: "ChatGPT-User", category: "user", pattern: /ChatGPT-User/i },
  { name: "ChatGPT-Agent", category: "user", pattern: /ChatGPT[- ]Agent/i },
  // Anthropic
  { name: "ClaudeBot", category: "training", pattern: /ClaudeBot/i },
  { name: "Claude-SearchBot", category: "search", pattern: /Claude-SearchBot/i },
  { name: "Claude-User", category: "user", pattern: /Claude-User/i },
  { name: "anthropic-ai", category: "training", pattern: /anthropic-ai/i },
  // Perplexity
  { name: "PerplexityBot", category: "search", pattern: /PerplexityBot/i },
  { name: "Perplexity-User", category: "user", pattern: /Perplexity-User/i },
  // Google
  // (Google-Extended is a robots.txt token only and never appears in a UA string)
  { name: "Google-CloudVertexBot", category: "other", pattern: /Google-CloudVertexBot/i },
  { name: "GoogleAgent-Mariner", category: "user", pattern: /GoogleAgent-Mariner/i },
  // Meta
  { name: "meta-externalagent", category: "training", pattern: /meta-externalagent/i },
  { name: "meta-externalfetcher", category: "user", pattern: /meta-externalfetcher/i },
  // Apple (Applebot-Extended is also a robots.txt token only)
  // Amazon
  { name: "Amazonbot", category: "other", pattern: /Amazonbot/i },
  { name: "NovaAct", category: "user", pattern: /NovaAct/i },
  // Others
  { name: "MistralAI-User", category: "user", pattern: /MistralAI-User/i },
  { name: "DuckAssistBot", category: "user", pattern: /DuckAssistBot/i },
  { name: "cohere-ai", category: "training", pattern: /cohere-(ai|training-data-crawler)/i },
  { name: "CCBot", category: "training", pattern: /CCBot/i },
  { name: "Bytespider", category: "training", pattern: /Bytespider/i },
  { name: "Diffbot", category: "training", pattern: /Diffbot/i },
  { name: "Omgilibot", category: "training", pattern: /Omgili(bot)?/i },
  { name: "ImagesiftBot", category: "training", pattern: /ImagesiftBot/i },
  { name: "Timpibot", category: "training", pattern: /Timpibot/i },
  { name: "AI2Bot", category: "training", pattern: /AI2Bot/i },
  { name: "YouBot", category: "search", pattern: /YouBot/i },
  { name: "PanguBot", category: "training", pattern: /PanguBot/i },
  { name: "Webzio-Extended", category: "training", pattern: /Webzio-Extended/i },
];

/**
 * @param userAgent The raw User-Agent header value
 * @returns The matched AI bot, or null if the request doesn't look like AI traffic
 */
export function detectAiTraffic(
  userAgent: string | string[] | undefined,
): AiTrafficMatch | null {
  const ua = Array.isArray(userAgent) ? userAgent.join(" ") : userAgent;
  if (!ua) {
    return null;
  }
  for (const { pattern, name, category } of AI_BOTS) {
    if (pattern.test(ua)) {
      return { name, category };
    }
  }
  return null;
}
