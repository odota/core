import assert from "node:assert";
import { suite, test } from "node:test";
import { detectAiTraffic } from "../svc/util/aiTraffic.ts";

suite("detectAiTraffic", () => {
  test("detects known AI bots and categorizes them", () => {
    const cases: [string, string, string][] = [
      [
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
        "GPTBot",
        "training",
      ],
      [
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
        "ChatGPT-User",
        "user",
      ],
      [
        "Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)",
        "OAI-SearchBot",
        "search",
      ],
      [
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
        "ClaudeBot",
        "training",
      ],
      ["Claude-User/1.0", "Claude-User", "user"],
      [
        "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0)",
        "PerplexityBot",
        "search",
      ],
      ["CCBot/2.0 (https://commoncrawl.org/faq/)", "CCBot", "training"],
    ];
    for (const [ua, name, category] of cases) {
      assert.deepEqual(detectAiTraffic(ua), { name, category }, ua);
    }
  });

  test("is case-insensitive", () => {
    assert.equal(detectAiTraffic("gptbot/1.0")?.name, "GPTBot");
  });

  test("does not flag regular browsers, search engines, or missing UAs", () => {
    const uas = [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "curl/8.4.0",
      "",
    ];
    for (const ua of uas) {
      assert.equal(detectAiTraffic(ua), null, ua);
    }
    assert.equal(detectAiTraffic(undefined), null);
  });
});
