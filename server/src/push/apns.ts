import { connect } from "node:http2";
import { importPKCS8, SignJWT } from "jose";
import type { WakePayload } from "./fcm";

export type ApnsEnvironment = "development" | "production";
export type ApnsResponse = { status: number; body: string };
export type ApnsTransport = (origin: string, token: string, headers: Record<string, string>, body: string) => Promise<ApnsResponse>;

// Node's HTTP/2 client is required: APNs does not accept an HTTP/1.1 fallback.
const transport: ApnsTransport = (origin, token, headers, body) => new Promise((resolve, reject) => {
  const session = connect(origin);
  let settled = false;
  const finish = (error?: Error, result?: ApnsResponse) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    session.destroy();
    if (error) reject(error); else resolve(result!);
  };
  const timeout = setTimeout(() => finish(new Error("APNs request timed out")), 8_000);
  session.on("error", (error) => finish(error));
  const req = session.request({ ":method": "POST", ":path": `/3/device/${token}`, ...headers });
  let status = 0, response = "";
  req.on("response", (headers) => { status = Number(headers[":status"]); });
  req.setEncoding("utf8");
  req.on("data", (data: string) => { response += data; });
  req.on("error", (error) => finish(error));
  req.on("end", () => finish(undefined, { status, body: response }));
  req.end(body);
});

export class ApnsSender {
  private key?: ReturnType<typeof importPKCS8>;
  private jwt?: { value: string; createdAt: number };
  constructor(private readonly opts: {
    teamId: string; keyId: string; privateKey: string; bundleId: string;
    transport?: ApnsTransport; now?: () => number;
  }) {}

  async send(token: string, payload: WakePayload, environment: ApnsEnvironment = "production") {
    if (!/^[a-f0-9]{2,512}$/i.test(token) || token.length % 2 !== 0) throw new Error("Invalid APNs token");
    const now = Math.floor((this.opts.now?.() ?? Date.now()) / 1000);
    if (!this.jwt || now - this.jwt.createdAt >= 50 * 60) {
      this.key ??= importPKCS8(this.opts.privateKey, "ES256");
      const value = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: this.opts.keyId })
        .setIssuer(this.opts.teamId).setIssuedAt(now).sign(await this.key);
      this.jwt = { value, createdAt: now };
    }
    const result = await (this.opts.transport ?? transport)(
      environment === "development" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com",
      token,
      { authorization: `bearer ${this.jwt.value}`, "apns-push-type": "pushtotalk",
        "apns-topic": `${this.opts.bundleId}.voip-ptt`, "apns-priority": "10", "apns-expiration": "0" },
      JSON.stringify({ aps: {}, msgId: payload.msgId, from: payload.from,
        senderName: payload.senderName, serverSentAt: payload.serverSentAt }),
    );
    let reason: string | undefined;
    try { reason = JSON.parse(result.body).reason; } catch { /* Successful APNs response has no body. */ }
    return { ok: result.status === 200, status: result.status, error: reason };
  }
}
