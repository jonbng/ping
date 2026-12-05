// AI summary for long live stretches (live talk spec §6.3). Behind an interface so tests and a missing key
// don't need the network.

export interface Summarizer {
  /** Two to four plain sentences, or null when the model returns nothing. */
  summarize(transcript: string): Promise<string | null>;
}

const SYSTEM =
  "You summarize a live voice conversation between two friends, given as a transcript with one line per " +
  "utterance (\"Name: words\"). Write two to four plain sentences about what they decided or talked about, " +
  "in the same language as the conversation. Refer to people by name. No preamble, no bullet points, no " +
  "quotes, and nothing that isn't in the transcript.";

const ENDPOINT = "https://api.deepinfra.com/v1/openai/chat/completions";
export const DEFAULT_SUMMARY_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017";

/** DeepInfra's OpenAI-compatible chat completions. */
export class DeepInfraSummarizer implements Summarizer {
  constructor(
    private readonly apiKey: string,
    private readonly model = DEFAULT_SUMMARY_MODEL,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = 60_000,
  ) {}

  async summarize(transcript: string): Promise<string | null> {
    const res = await this.fetchFn(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 2000,
        temperature: 0.3,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: transcript },
        ],
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`summary failed: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = json.choices?.[0]?.message?.content;
    const text = typeof content === "string" ? content.trim() : "";
    return text || null;
  }
}
