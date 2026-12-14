let registration: Promise<ServiceWorkerRegistration> | undefined;

export function registerAppWorker() {
  registration ??= navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch((error) => {
    registration = undefined;
    throw error;
  });
  return registration;
}

export async function getDeviceSubscription() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return await registration?.pushManager.getSubscription() ?? null;
}
