"use client";

import { useEffect } from "react";
import { registerAppWorker } from "../lib/pwa";

export function PwaRegistration() {
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      void registerAppWorker().catch((error) => console.warn("App service worker registration failed", error));
    }
  }, []);

  return null;
}
