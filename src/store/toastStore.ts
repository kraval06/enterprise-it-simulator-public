import { create } from "zustand";

export interface Toast {
  id: string;
  kind: "success" | "error" | "info";
  message: string;
}

/** A notification kept for the taskbar's notification center after its toast fades. */
export interface NotificationEntry extends Toast {
  at: number;
  read: boolean;
}

interface ToastState {
  toasts: Toast[];
  history: NotificationEntry[];
  /** `sound`: play the notification chime (new tickets) at the tray volume. */
  push: (kind: Toast["kind"], message: string, opts?: { sound?: boolean }) => void;
  dismiss: (id: string) => void;
  markAllRead: () => void;
  clearHistory: () => void;
}

const HISTORY_LIMIT = 50;
let counter = 0;

export const VOLUME_KEY = "mrta.notificationVolume";

export function readVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY) ?? "60");
    return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 60;
  } catch {
    return 60;
  }
}

/** A short two-tone chime via Web Audio — no audio files. Silent at volume 0. */
export function playChime(volume = readVolume()) {
  if (volume <= 0 || typeof window === "undefined") return;
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const gain = ctx.createGain();
    gain.gain.value = (volume / 100) * 0.2;
    gain.connect(ctx.destination);
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(ctx.currentTime + i * 0.12);
      osc.stop(ctx.currentTime + i * 0.12 + 0.1);
    });
    setTimeout(() => ctx.close().catch(() => undefined), 600);
  } catch {
    // audio unavailable (autoplay policy, headless) — notifications still show
  }
}

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  history: [],
  push: (kind, message, opts) => {
    counter += 1;
    const id = `toast-${counter}`;
    set((s) => ({
      toasts: [...s.toasts, { id, kind, message }],
      history: [{ id, kind, message, at: Date.now(), read: false }, ...s.history].slice(0, HISTORY_LIMIT),
    }));
    if (opts?.sound) playChime();
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 4500);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  markAllRead: () => set((s) => ({ history: s.history.map((h) => ({ ...h, read: true })) })),
  clearHistory: () => set({ history: [] }),
}));
