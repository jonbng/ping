// AI summary for long live stretches (live talk spec §6.3). Behind an interface so tests and a missing key
// don't need the network.
import Anthropic from "@anthropic-ai/sdk";

export interface Summarizer {
  /** Two to four plain sentences, or null when the model declines or returns nothing. */
  summarize(transcript: string): Promise<string | null>;
}

const SYSTEM =
  "You summarize a live voice conversation between two friends, given as a transcript with one line per " +
  "utterance (\"Name: words\"). Write two to four plain sentences about what they decided or talked about, " +
  "in the same language as the conversation. Refer to people by name. No preamble, no bullet points, no " +
  "quotes, and nothing that isn't in the transcript.";

export class ClaudeSummarizer implements Summarizer {
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model = "claude-haiku-5-5") {
    this.client = new Anthropic({ apiKey, timeout: 60_000 });
  }

  async summarize(transcript: string): Promise<string | null> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 2000,
      output_config: { effort: "low" },
      system: SYSTEM,
      messages: [{ role: "user", content: transcript }],
    });
    if (response.stop_reason === "refusal") return null;
    const text = response.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("")
      .trim();
    return text || null;
  }
}
