// Chooses how to wake a receiver: an open control socket (Android warm mode) or an FCM push.
import type { StoredMessage } from "../messageStore";
import type { ServerControl } from "../protocol";
import type { Registry } from "../registry";
import type { ApnsSender } from "./apns";
import type { FcmSender } from "./fcm";

export interface ControlChannel {
  send(msg: ServerControl): void;
}

export type WakeResult = { via: "control" | "fcm" | "apns" | "none"; sentAt: number; status?: number; error?: string };

export class PushRouter {
  private readonly controls = new Map<string, ControlChannel>();

  constructor(private readonly opts: { registry: Registry; fcm?: FcmSender; apns?: Pick<ApnsSender, "send">; relayUrl: string }) {}

  attachControl(deviceId: string, ch: ControlChannel): () => void {
    this.controls.set(deviceId, ch);
    return () => {
      if (this.controls.get(deviceId) === ch) this.controls.delete(deviceId);
    };
  }

  async wake(receiverId: string, m: StoredMessage): Promise<WakeResult> {
    const serverSentAt = Date.now();
    const reg = await this.opts.registry.get(receiverId);
    // An iOS socket can remain attached after suspension. Always wake through APNs.
    if (reg?.platform === "ios" && this.opts.apns) {
      const r = await this.opts.apns.send(reg.token, {
        msgId: m.msgId, from: m.from, senderName: m.senderName,
        relayUrl: this.opts.relayUrl, serverSentAt,
      }, reg.environment);
      if (r.status === 410 || r.error === "BadDeviceToken" || r.error === "Unregistered")
        await this.opts.registry.remove(receiverId, reg.token);
      return { via: "apns", sentAt: Date.now(), status: r.status, error: r.error };
    }
    const ctl = this.controls.get(receiverId);
    if (ctl) {
      ctl.send({ type: "incoming", msgId: m.msgId, from: m.from, senderName: m.senderName, serverSentAt });
      return { via: "control", sentAt: Date.now() };
    }
    if (!reg || reg.platform !== "android" || !this.opts.fcm) return { via: "none", sentAt: Date.now() };
    const r = await this.opts.fcm.send(reg.token, {
      msgId: m.msgId,
      from: m.from,
      senderName: m.senderName,
      relayUrl: this.opts.relayUrl,
      serverSentAt,
    });
    // FCM says the token is dead (app uninstalled / data cleared): forget it until the device re-registers.
    if (r.status === 404 || r.error?.includes("UNREGISTERED")) await this.opts.registry.remove(receiverId);
    return { via: "fcm", sentAt: Date.now(), status: r.status, error: r.error };
  }

  /** "You missed a message" push: FCM only (never the warm socket), normal priority, kept for a day. */
  async notifyMissed(receiverId: string, n: { from: string; senderName: string; count: number }): Promise<void> {
    const reg = await this.opts.registry.get(receiverId);
    if (!reg || reg.platform !== "android" || !this.opts.fcm) return;
    const r = await this.opts.fcm.sendData(
      reg.token,
      { type: "missed", senderId: n.from, senderName: n.senderName, count: String(n.count) },
      { priority: "NORMAL", ttl: "86400s" },
    );
    if (r.status === 404 || r.error?.includes("UNREGISTERED")) await this.opts.registry.remove(receiverId);
    else if (!r.ok) throw new Error(`FCM ${r.status} ${(r.error ?? "").slice(0, 200)}`);
  }
}
