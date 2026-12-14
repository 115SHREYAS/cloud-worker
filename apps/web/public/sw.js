self.addEventListener("push", (event) => {
  let message;
  try {
    message = event.data?.json();
  } catch {
    // Every push must show a notification, including payloads from older versions.
  }
  const taskId = typeof message?.taskId === "string" ? message.taskId : null;
  event.waitUntil(self.registration.showNotification("Cloud Worker", {
    body: typeof message?.body === "string" ? message.body : "A task has an update.",
    icon: "/pwa/icon-192.png",
    tag: taskId ? `task:${taskId}` : "cloud-worker",
    data: { taskId },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL("/", self.location.origin);
  const taskId = event.notification.data?.taskId;
  if (typeof taskId === "string") url.searchParams.set("task", taskId);

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find((client) => client.url === url.href);
    if (existing) return existing.focus();
    return self.clients.openWindow(url.href);
  })());
});
