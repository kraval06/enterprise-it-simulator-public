import { create } from "zustand";

/**
 * Lets another console (Intune's device details) ask Remote Desktop to connect to a
 * device. The request waits here until the Remote Desktop app handles it, so it works
 * whether that app is closed, minimized, or already connected somewhere else.
 */
export interface RemoteConnectRequest {
  deviceId: string;
  hostname: string;
  nonce: number;
}

interface RemoteDesktopStore {
  request: RemoteConnectRequest | null;
  requestConnection: (deviceId: string, hostname: string) => void;
  clearRequest: (nonce: number) => void;
}

let nonce = 0;

export const useRemoteDesktopStore = create<RemoteDesktopStore>((set) => ({
  request: null,
  requestConnection: (deviceId, hostname) => {
    nonce += 1;
    set({ request: { deviceId, hostname, nonce } });
  },
  clearRequest: (n) => set((s) => (s.request?.nonce === n ? { request: null } : s)),
}));

/** What a connect request means given the session already open, if any. */
export function decideConnectRequest(currentDeviceId: string | null, requestedDeviceId: string): "connect" | "already-connected" | "confirm-switch" {
  if (!currentDeviceId) return "connect";
  return currentDeviceId === requestedDeviceId ? "already-connected" : "confirm-switch";
}
