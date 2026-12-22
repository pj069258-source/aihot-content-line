// DeepSeek（任何 OpenAI 兼容接口）的最小呼叫封裝。零依賴，用 Node 內建 fetch。
import { config } from "../config.mjs";

/**
 * 本行程累計的用量。每個 stage 都係獨立行程，所以喺行程內累加就等於「今次跑嘅用量」。
 * 由呼叫方讀取並寫入 out/usage.json，方便追蹤成本。
 */
export const llmUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };

export async function chat({ system, user, maxTokens = 3000, temperature = 0.7 }) {
  const base = config.llm.baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.llm.apiKey}`,
    },
    body: JSON.stringify({
      model: config.llm.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: maxTokens,
      temperature,
      ...config.llm.extra,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`LLM ${res.status} ${res.statusText}\n${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  llmUsage.calls += 1;
  llmUsage.inputTokens += json.usage?.prompt_tokens ?? 0;
  llmUsage.outputTokens += json.usage?.completion_tokens ?? 0;
  return {
    content: json.choices?.[0]?.message?.content ?? "",
    usage: json.usage ?? null,
    model: json.model ?? config.llm.model,
  };
}
