"use client";

import { useEffect, useState } from "react";
import { DevicePushSubscriptionSchema } from "@cloud-worker/shared";
import { getPushPublicKey, updateDevicePush } from "../lib/api";
import { registerAppWorker } from "../lib/pwa";

type PushSettings = {
  registration: ServiceWorkerRegistration;
  applicationServerKey: Uint8Array<ArrayBuffer> | null;
  enabled: boolean;
};

function matchesServerKey(subscription: PushSubscription, key: Uint8Array) {
  const savedKey = subscription.options.applicationServerKey;
  return savedKey?.byteLength === key.byteLength && new Uint8Array(savedKey).every((byte, index) => byte === key[index]);
}

export function DeviceNotifications() {
  const [installHint, setInstallHint] = useState("");
  const [settings, setSettings] = useState<PushSettings | null>(null);
  const [message, setMessage] = useState("Checking notification availability…");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const installed = window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;

    async function load() {
      if (!installed && appleMobile) {
        setInstallHint("In Safari, tap Share, then Add to Home Screen. Open Cloud Worker from its icon to enable notifications.");
        setMessage("Home Screen notifications require iOS or iPadOS 16.4 or later.");
        return;
      }
      if (!installed && /Android/i.test(navigator.userAgent)) {
        setInstallHint("In Chrome, open the menu and choose Install app or Add to Home screen.");
      }
      if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
        setMessage("Notifications require HTTPS and a browser that supports Web Push.");
        return;
      }

      const [publicKey] = await Promise.all([getPushPublicKey(), registerAppWorker()]);
      const applicationServerKey = publicKey
        ? Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0))
        : null;
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const enabled = subscription !== null && (!applicationServerKey || matchesServerKey(subscription, applicationServerKey))
        && await updateDevicePush({ action: "status", endpoint: subscription.endpoint });
      if (cancelled) return;
      setSettings({ registration, applicationServerKey, enabled });
      setMessage(!publicKey ? "Notifications are unavailable on this server." :
        Notification.permission === "denied" ? "Allow notifications in your browser or device settings, then reopen this screen." :
          "Get alerts when a turn is ready for follow-up, a task completes, or a task fails.");
    }

    void load().catch(() => { if (!cancelled) setMessage("Could not check notifications. Reopen this screen to retry."); });
    return () => { cancelled = true; };
  }, []);

  async function toggle() {
    if (!settings) return;
    const { registration, applicationServerKey, enabled } = settings;
    setBusy(true);
    setError("");
    try {
      // Request permission before awaiting subscription or network operations on iOS.
      if (!enabled && await Notification.requestPermission() !== "granted") {
        setError("Allow notifications in your browser or device settings to get task alerts.");
        return;
      }
      let subscription = await registration.pushManager.getSubscription();
      if (enabled) {
        if (subscription) {
          await updateDevicePush({ action: "disable", endpoint: subscription.endpoint });
          await subscription.unsubscribe().catch(() => {});
        }
      } else if (applicationServerKey) {
        if (subscription && !matchesServerKey(subscription, applicationServerKey)) {
          await updateDevicePush({ action: "disable", endpoint: subscription.endpoint });
          await subscription.unsubscribe();
          subscription = null;
        }
        subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        const parsed = DevicePushSubscriptionSchema.safeParse(subscription.toJSON());
        if (!parsed.success) throw new Error("This browser's push service is unsupported.");
        await updateDevicePush({ action: "enable", subscription: parsed.data });
      }
      setSettings({ ...settings, enabled: !enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update notifications on this device.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 p-4">
      {installHint && (
        <div>
          <h4 className="text-sm font-medium text-foreground">Install Cloud Worker</h4>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{installHint}</p>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48">
          <h4 className="text-sm font-medium text-foreground">Task notifications</h4>
          <p className="mt-0.5 text-xs leading-relaxed text-zinc-400">{message}</p>
        </div>
        {settings && (settings.enabled || (settings.applicationServerKey && Notification.permission !== "denied")) && (
          <button type="button" className="cw-button cw-button-secondary text-xs" disabled={busy} onClick={toggle}>
            {busy ? "Updating…" : settings.enabled ? "Disable on this device" : "Enable on this device"}
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
    </div>
  );
}
