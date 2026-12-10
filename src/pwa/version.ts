import { APP_VERSION, BUILD_TIME } from "./release";

export interface VersionInfo {
  appVersion: string;
  buildTime: string;
}

let activeRegistration: ServiceWorkerRegistration | null = null;
let autoReloadAttached = false;

export function getBakedVersionInfo(): VersionInfo {
  return {
    appVersion: APP_VERSION,
    buildTime: BUILD_TIME,
  };
}

export async function loadVersionInfo(): Promise<VersionInfo> {
  return getBakedVersionInfo();
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (import.meta.env?.DEV) return null;
  try {
    const registration = await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
    activeRegistration = registration;
    return registration;
  } catch {
    return null;
  }
}

export async function checkForServiceWorkerUpdate(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const registration =
      activeRegistration ?? (await navigator.serviceWorker.getRegistration("/")) ?? null;
    if (registration) {
      activeRegistration = registration;
      await registration.update();
    }
  } catch {
    return;
  }
}

export async function queryControllerVersion(): Promise<string | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  const controller = navigator.serviceWorker.controller;
  if (!controller || typeof MessageChannel === "undefined") return null;
  return new Promise<string | null>((resolve) => {
    const channel = new MessageChannel();
    const timer = window.setTimeout(() => resolve(null), 500);
    channel.port1.onmessage = (event: MessageEvent<{ version?: string }>) => {
      window.clearTimeout(timer);
      resolve(typeof event.data?.version === "string" ? event.data.version : null);
    };
    try {
      controller.postMessage({ type: "GET_VERSION" }, [channel.port2]);
    } catch {
      window.clearTimeout(timer);
      resolve(null);
    }
  });
}

// Attach BEFORE async bootstrap. Suppress only the first-install controller claim,
// while keeping the listener active so any subsequent deploy upgrades the open tab.
export function enableServiceWorkerAutoReload(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (autoReloadAttached) return;
  autoReloadAttached = true;

  let hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });
}
