import { z } from "zod";

export const PushEndpointSchema = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return false;
    const host = url.hostname;
    return host === "fcm.googleapis.com" || host === "updates.push.services.mozilla.com" || host.endsWith(".push.apple.com");
  } catch {
    return false;
  }
}, "Unsupported push service");

export const DevicePushSubscriptionSchema = z.object({
  endpoint: PushEndpointSchema,
  keys: z.object({
    p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
});
export type DevicePushSubscription = z.infer<typeof DevicePushSubscriptionSchema>;

export const DevicePushRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("enable"), subscription: DevicePushSubscriptionSchema }),
  z.object({ action: z.enum(["status", "disable"]), endpoint: PushEndpointSchema }),
]);
export type DevicePushRequest = z.infer<typeof DevicePushRequestSchema>;
