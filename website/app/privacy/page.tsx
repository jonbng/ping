import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy",
  description:
    "Ping's privacy policy: what's stored, who's involved, what never happens.",
};

export default function PrivacyPage() {
  return (
    <main className="policy">
      <Link href="/" className="back">
        ← Ping
      </Link>
      <h1>Privacy</h1>
      <p>
        Ping is a voice messenger for friends. This is the whole policy —
        there isn't much to it.
      </p>

      <h2>What's stored</h2>
      <ul>
        <li>
          The name and look you pick — a color, a shape, a sound. No email, no
          phone number, no account.
        </li>
        <li>
          Your friend list, and the voice messages and transcripts you send, so
          friends can catch up on what they missed.
        </li>
        <li>A random device ID and token, so your phone can reach the relay.</li>
      </ul>

      <h2>Who else is involved</h2>
      <ul>
        <li>Google (Firebase) delivers the push that wakes your phone.</li>
        <li>
          ElevenLabs and OpenAI turn your audio into transcripts; first names
          go along as hints for accuracy.
        </li>
        <li>
          Dubbing is off unless you turn it on — it, and summaries of long live
          talks, run through ElevenLabs and DeepInfra.
        </li>
        <li>
          The relay keeps timing logs (how fast messages travel) so delivery
          stays quick.
        </li>
      </ul>

      <h2>What never happens</h2>
      <p>
        No ads. No trackers. No analytics profiles. Nothing is sold or shared
        with anyone.
      </p>

      <p>
        Questions, or want something deleted?{" "}
        <a href="https://github.com/jonbng/ping">Open an issue</a> or just ask
        Jonathan.
      </p>
    </main>
  );
}
