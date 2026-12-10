import { PRODUCT_NAME, PRODUCT_TAGLINE } from "@/lib/product";
import IndependenceNotice from "@/components/shared/IndependenceNotice";

/** Frame shared by the platform pages (outside the simulated organization). */
export default function PlatformShell({ children, wide = false }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <div
      className="flex min-h-screen w-full items-start justify-center px-4 py-12"
      style={{ background: "linear-gradient(135deg, #0a3d62 0%, #0c2461 45%, #1e3799 100%)" }}
    >
      <div className={`flex w-full ${wide ? "max-w-4xl" : "max-w-md"} flex-col items-center gap-3`}>
        <div className="w-full rounded-lg bg-white/95 p-6 text-slate-800 shadow-2xl">
          <div className="mb-5 border-b border-slate-200 pb-3">
            <div className="flex items-center gap-2">
              <span className="rounded bg-[#0c2461] px-2 py-0.5 text-xs font-semibold tracking-wide text-white">TRAINING PLATFORM</span>
              <span className="text-sm font-semibold text-slate-700">{PRODUCT_NAME}</span>
            </div>
            <p className="mt-1 text-xs text-slate-500">{PRODUCT_TAGLINE}</p>
          </div>
          {children}
        </div>
        <IndependenceNotice />
      </div>
    </div>
  );
}
