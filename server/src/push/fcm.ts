// FCM HTTP v1 sender: high-priority, data-only wake message (spec §6.3).
// ttl 30 s = the delivery queue's connect timeout: a push must not arrive after the queue gave up on it.
// Auth: service-account JWT (RS256) exchanged for an OAuth2 access token, cached until shortly before expiry.
import { importPKCS8, SignJWT } from "jose";

export interface WakePayload {
  msgId: string;
  from: string;
  senderName: string;
  relayUrl: string;
  serverSentAt: number;
}

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id: string;
}

/**
 * Parses and sanity-checks a Firebase service-account key (Project settings → Service accounts →
 * Generate new private key). Throws a readable error for the common mix-up with google-services.json.
 */
export function parseServiceAccount(json: string): ServiceAccount {
  const o = JSON.parse(json) as Record<string, unknown>;
  if ("project_info" in o && "client" in o)
    throw new Error(
      "this is google-services.json (the Android app config), not a service-account key. " +
        "Download one from Firebase → Project settings → Service accounts → Generate new private key.",
    );
  const { project_id, client_email, private_key } = o;
  if (typeof project_id !== "string" || typeof client_email !== "string")
    throw new Error("not a service-account key: missing project_id/client_email");
  if (typeof private_key !== "string" || !private_key.includes("-----BEGIN PRIVATE KEY-----"))
    throw new Error("not a service-account key: private_key is missing or not a PEM PKCS#8 key");
  return { project_id, client_email, private_key };
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

export class FcmSender {
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private token?: { value: string; expiresAt: number };

  constructor(
    private readonly opts: { serviceAccount: ServiceAccount; fetch?: typeof fetch; now?: () => number; log?: (line: string) => void },
  ) {
    // workerd throws "Illegal invocation" if the global fetch is later called as a method
    // (this.fetch()). A wrapper keeps the call bare. Bun does not care, which is why the VPS woke.
    this.fetch = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? console.log;
  }

  /**
   * Keeps setup off the wake path: refreshes the OAuth token well before it expires (otherwise the exchange
   * runs inline once an hour) and touches the FCM origin so a pooled TLS connection is ready. Never throws.
   */
  async warm(): Promise<void> {
    try {
      await this.accessToken(10 * 60_000);
      await this.fetch("https://fcm.googleapis.com/", { method: "HEAD" });
    } catch (e) {
      this.log(`[fcm] keep-warm failed: ${(e as Error).message}`);
    }
  }

  /** Calls warm() now and every intervalMs. Returns a stop function. */
  startKeepWarm(intervalMs = 45_000): () => void {
    void this.warm();
    const t = setInterval(() => void this.warm(), intervalMs);
    return () => clearInterval(t);
  }

  async send(token: string, p: WakePayload): Promise<{ ok: boolean; status: number; error?: string }> {
    // FCM reserves the data key "from" (400 INVALID_ARGUMENT), so the sender id travels as "senderId".
    const data: Record<string, string> = {
      msgId: p.msgId,
      senderId: p.from,
      senderName: p.senderName,
      relayUrl: p.relayUrl,
      serverSentAt: String(p.serverSentAt),
    };
    return this.sendData(token, data, { priority: "HIGH", ttl: "30s" });
  }

  async sendData(
    token: string,
    data: Record<string, string>,
    android: { priority: "HIGH" | "NORMAL"; ttl: string },
  ): Promise<{ ok: boolean; status: number; error?: string }> {
    const access = await this.accessToken();
    const res = await this.fetch(
      `https://fcm.googleapis.com/v1/projects/${this.opts.serviceAccount.project_id}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { token, data, android } }),
      },
    );
    if (res.ok) return { ok: true, status: res.status };
    return { ok: false, status: res.status, error: await res.text() };
  }

  private async accessToken(marginMs = 60_000): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt - marginMs) return this.token.value;
    const sa = this.opts.serviceAccount;
    const key = await importPKCS8(sa.private_key, "RS256");
    const iat = Math.floor(this.now() / 1000);
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(sa.client_email)
      .setAudience(TOKEN_URL)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 3600)
      .sign(key);
    const res = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    if (!res.ok) throw new Error(`FCM token exchange failed: ${res.status} ${await res.text()}`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, expiresAt: this.now() + j.expires_in * 1000 };
    return j.access_token;
  }
}
