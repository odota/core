import { buildExplorerSystemPrompt } from "./explorerSchema.ts";

export class LlmNotConfiguredError extends Error {
  constructor(message = "natural language query service is not configured") {
    super(message);
    this.name = "LlmNotConfiguredError";
  }
}

export class LlmUnavailableError extends Error {
  constructor(message = "LLM service unavailable") {
    super(message);
    this.name = "LlmUnavailableError";
  }
}

export class LlmTimeoutError extends Error {
  constructor(message = "LLM request timed out") {
    super(message);
    this.name = "LlmTimeoutError";
  }
}

export class UnanswerableQuestionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnanswerableQuestionError";
  }
}

export interface LlmConfig {
  apiUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface GeneratedSql {
  sql: string;
  explanation: string;
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

function buildCompletionsUrl(apiUrl: string): string {
  const trimmed = apiUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function parseLlmJson(content: string): GeneratedSql {
  let cleaned = content.trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  let parsed: any;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new LlmUnavailableError("LLM returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new LlmUnavailableError("LLM returned unexpected payload");
  }
  if (parsed.can_answer === false) {
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : "question cannot be answered from the permitted pro match tables";
    throw new UnanswerableQuestionError(reason);
  }
  if (typeof parsed.sql !== "string" || !parsed.sql.trim()) {
    throw new LlmUnavailableError("LLM response missing SQL");
  }
  const explanation =
    typeof parsed.explanation === "string" ? parsed.explanation.trim() : "";
  return {
    sql: parsed.sql.trim(),
    explanation,
  };
}

async function callOpenAiCompatible(
  messages: ChatMessage[],
  llmConfig: LlmConfig,
): Promise<GeneratedSql> {
  if (!llmConfig.apiUrl || !llmConfig.apiUrl.trim()) {
    throw new LlmNotConfiguredError();
  }
  const url = buildCompletionsUrl(llmConfig.apiUrl);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (llmConfig.apiKey) {
    headers["Authorization"] = `Bearer ${llmConfig.apiKey}`;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: llmConfig.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages,
      }),
      signal: AbortSignal.timeout(llmConfig.timeoutMs),
    });
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      throw new LlmTimeoutError();
    }
    throw new LlmUnavailableError(`LLM request failed: ${e?.message || e}`);
  }

  if (!response.ok) {
    throw new LlmUnavailableError(
      `LLM upstream returned HTTP ${response.status}`,
    );
  }

  let data: any;
  try {
    data = await response.json();
  } catch {
    throw new LlmUnavailableError("LLM returned non-JSON HTTP body");
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new LlmUnavailableError("LLM returned empty completion");
  }

  return parseLlmJson(content);
}

export async function generateSqlFromQuestion(
  question: string,
  llmConfig: LlmConfig,
  now: Date = new Date(),
): Promise<GeneratedSql> {
  const messages: ChatMessage[] = [
    { role: "system", content: buildExplorerSystemPrompt(now) },
    {
      role: "user",
      content: `Question about Dota 2 pro matches:\n${question}`,
    },
  ];
  return callOpenAiCompatible(messages, llmConfig);
}

export async function repairSqlFromError(
  question: string,
  failedSql: string,
  pgError: string,
  llmConfig: LlmConfig,
  now: Date = new Date(),
): Promise<GeneratedSql> {
  const messages: ChatMessage[] = [
    { role: "system", content: buildExplorerSystemPrompt(now) },
    {
      role: "user",
      content: `Question about Dota 2 pro matches:\n${question}`,
    },
    {
      role: "assistant",
      content: JSON.stringify({
        can_answer: true,
        sql: failedSql,
        explanation: "",
      }),
    },
    {
      role: "user",
      content: `That PostgreSQL query failed with error:\n${pgError}\n\nPlease fix the SQL query while still obeying all rules, or return can_answer: false if it cannot be answered.`,
    },
  ];
  return callOpenAiCompatible(messages, llmConfig);
}
