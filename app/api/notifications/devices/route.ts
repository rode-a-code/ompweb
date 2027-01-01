import { isValidNotificationId, parseNotificationPrefs } from "@/lib/notification-events";
import { getVapidPublicKey, rememberDeviceOwner } from "@/lib/notification-hub";
import { getDevice, parsePushSubscription, saveDevice } from "@/lib/notification-store";
import { isRecord } from "@/lib/type-guards";
import { requestOwner } from "@/lib/web-auth";

/** GET /api/notifications/devices?deviceId= — VAPID public key and whether this device has a push subscription. */
export async function GET(req: Request) {
  const deviceId = new URL(req.url).searchParams.get("deviceId");
  if (isValidNotificationId(deviceId)) rememberDeviceOwner(deviceId, requestOwner(req));
  const device = isValidNotificationId(deviceId) ? getDevice(deviceId) : undefined;
  return Response.json({ publicKey: getVapidPublicKey(), subscribed: Boolean(device?.subscription) });
}

/** PUT /api/notifications/devices { deviceId, prefs, subscription? } — an omitted subscription keeps the stored one. */
export async function PUT(req: Request) {
  const body: unknown = await req.json().catch(() => null);
  if (!isRecord(body) || !isValidNotificationId(body.deviceId)) {
    return Response.json({ error: "deviceId is required", code: "invalid_device" }, { status: 400 });
  }
  const subscription = body.subscription === undefined ? undefined : parsePushSubscription(body.subscription);
  if (subscription === null) return Response.json({ error: "Invalid push subscription", code: "invalid_subscription" }, { status: 400 });
  rememberDeviceOwner(body.deviceId, requestOwner(req));
  const device = saveDevice(body.deviceId, parseNotificationPrefs(body.prefs), subscription);
  return Response.json({ subscribed: Boolean(device.subscription) });
}
