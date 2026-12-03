"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { X, Loader2, CheckCircle2, XCircle, Laptop, Monitor, Wand2 } from "lucide-react";
import { org, srv } from "@/lib/org";

type Kind = "LAPTOP" | "DESKTOP";
interface Computer { id: string; assetTag: string; model: string; serialNumber: string; kind: Kind; hostname: string | null; conditionRating: string }
interface Options {
  departments: { id: string; name: string; group: string | null; managers: { id: string; displayName: string; jobTitle: string }[] }[];
  licenses: { id: string; skuName: string; available: number }[];
  computers: Computer[];
}
interface Reservation {
  token: string; kind: Kind; assetId: string; assetTag: string; serialNumber: string; manufacturer: string; model: string; conditionRating: string;
  purchaseDate: string; warrantyExpiration: string; location: string; existingDeviceId: string | null; hostname: string; hostnameFixed: boolean; expiresAt: string;
}

async function post(body: unknown) {
  const res = await fetch("/api/onboarding/computers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, data: await res.json() };
}

/** Releases a held computer; uses a beacon when the page itself is going away. */
function release(token: string, beacon = false) {
  const body = JSON.stringify({ action: "release", token });
  if (beacon && typeof navigator !== "undefined" && navigator.sendBeacon) navigator.sendBeacon("/api/onboarding/computers", new Blob([body], { type: "application/json" }));
  else void fetch("/api/onboarding/computers", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true });
}

/**
 * Scenario E: one guided flow — account, department group, license, computer, Intune
 * enrollment. The computer is reserved as soon as one is chosen (Auto-Assign or the
 * list) so a second wizard can't take it, and released if this wizard is cancelled.
 */
export default function OnboardingWizard({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [opts, setOpts] = useState<Options | null>(null);
  const [form, setForm] = useState({ firstName: "", lastName: "", jobTitle: "", departmentId: "", managerId: "", officeLocation: `${org().shortName} Headquarters`, phoneExtension: "", licenseId: "", hostname: "" });
  const [reservation, setReservation] = useState<Reservation | null>(null);
  const [computerMsg, setComputerMsg] = useState<{ tone: "info" | "warn"; text: string } | null>(null);
  const [computerBusy, setComputerBusy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; steps: { label: string; ok: boolean; detail: string }[] } | null>(null);
  // The token to release on cancel/unmount; cleared once onboarding consumed or released it.
  const held = useRef<string | null>(null);

  const loadOptions = useCallback(() => {
    fetch("/api/onboarding")
      .then((r) => r.json())
      .then((o: Options) => {
        setOpts(o);
        setForm((f) => ({ ...f, licenseId: f.licenseId || (o.licenses.find((l) => l.skuName === "Microsoft 365 E3")?.id ?? o.licenses[0]?.id ?? "") }));
      });
  }, []);
  useEffect(loadOptions, [loadOptions]);

  useEffect(() => {
    const onUnload = () => held.current && release(held.current, true);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("pagehide", onUnload);
      if (held.current) release(held.current);
    };
  }, []);

  const set = (k: keyof typeof form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const dept = opts?.departments.find((d) => d.id === form.departmentId);

  function accept(r: Reservation) {
    held.current = r.token;
    setReservation(r);
    setForm((f) => ({ ...f, hostname: r.hostname }));
    setComputerMsg({ tone: "info", text: `${r.assetTag} is reserved for this onboarding until ${new Date(r.expiresAt).toLocaleTimeString()}.` });
  }

  async function autoAssign(kind: Kind) {
    setComputerBusy(kind);
    setComputerMsg(null);
    const { ok, data } = await post({ action: "auto-assign", kind, releaseToken: held.current });
    setComputerBusy(null);
    if (!ok) return setComputerMsg({ tone: "warn", text: data.error ?? "Could not reserve a computer." });
    if (!data.reservation) {
      if (held.current) { held.current = null; setReservation(null); }
      return setComputerMsg({ tone: "warn", text: data.message });
    }
    accept(data.reservation);
    loadOptions();
  }

  async function choose(assetId: string) {
    if (!assetId || assetId === reservation?.assetId) return;
    setComputerBusy("choose");
    const { ok, data } = await post({ action: "reserve", assetId, releaseToken: held.current });
    setComputerBusy(null);
    if (!ok) return setComputerMsg({ tone: "warn", text: data.error });
    accept(data.reservation);
    loadOptions();
  }

  async function autofillName() {
    const kind = reservation?.kind ?? "LAPTOP";
    setComputerBusy("name");
    const { ok, data } = await post({ action: "autofill-name", kind, token: held.current });
    setComputerBusy(null);
    if (!ok) return setComputerMsg({ tone: "warn", text: data.error });
    setForm((f) => ({ ...f, hostname: data.hostname }));
    setComputerMsg({ tone: "info", text: data.note });
  }

  function cancel() {
    if (held.current) release(held.current);
    held.current = null;
    onClose();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!reservation) return setError("Choose a computer first: Auto-Assign Laptop, Auto-Assign Desktop, or pick one from the list.");
    setError(null);
    setBusy(true);
    const res = await fetch("/api/onboarding", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...form, computerAssetId: reservation.assetId, reservationToken: reservation.token }) });
    const data = await res.json();
    setBusy(false);
    if (!res.ok) return setError(data.error);
    // The server either consumed the reservation or released it; nothing left to release.
    held.current = null;
    setResult(data);
    onDone();
  }

  const input = "w-full rounded border border-slate-300 px-2 py-1.5 outline-none focus:border-blue-600";
  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30">
      <div className="mrta-scroll max-h-[90%] w-[520px] overflow-y-auto rounded-lg bg-white p-5 shadow-2xl" data-testid="onboarding-wizard">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-800">Onboard new hire</h2>
          <button onClick={result ? onClose : cancel} aria-label="Close" className="rounded p-1 hover:bg-slate-100">
            <X size={16} />
          </button>
        </div>
        {!opts ? (
          <p className="text-xs text-slate-400">Loading…</p>
        ) : result ? (
          <div className="space-y-2 text-xs">
            <p className={`font-medium ${result.ok ? "text-emerald-700" : "text-red-700"}`}>{result.ok ? "Onboarding complete." : "Onboarding stopped — earlier steps stay done; finish the rest by hand."}</p>
            <ol className="space-y-1">
              {result.steps.map((s) => (
                <li key={s.label} className="flex gap-2">
                  {s.ok ? <CheckCircle2 size={14} className="shrink-0 text-emerald-600" /> : <XCircle size={14} className="shrink-0 text-red-600" />}
                  <span>
                    <span className="font-medium">{s.label}</span> — {s.detail}
                  </span>
                </li>
              ))}
            </ol>
            <button onClick={onClose} className="mt-2 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800">
              Done
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="grid grid-cols-2 gap-3 text-xs">
            <label>
              First name
              <input required value={form.firstName} onChange={(e) => set("firstName")(e.target.value)} className={input} />
            </label>
            <label>
              Last name
              <input required value={form.lastName} onChange={(e) => set("lastName")(e.target.value)} className={input} />
            </label>
            <label className="col-span-2">
              Job title
              <input required value={form.jobTitle} onChange={(e) => set("jobTitle")(e.target.value)} className={input} />
            </label>
            <label>
              Department
              <select required value={form.departmentId} onChange={(e) => setForm((f) => ({ ...f, departmentId: e.target.value, managerId: "" }))} className={input}>
                <option value="">Choose…</option>
                {opts.departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Manager
              <select value={form.managerId} onChange={(e) => set("managerId")(e.target.value)} disabled={!dept} className={input}>
                <option value="">{dept ? "None" : "Choose a department first"}</option>
                {dept?.managers.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName} — {m.jobTitle}
                  </option>
                ))}
              </select>
            </label>
            {dept && <p className="col-span-2 text-[11px] text-slate-500">Account goes in OU={dept.name}{dept.group ? ` and is added to ${dept.group}` : " (this department has no department group)"}.</p>}
            <label>
              Office
              <input value={form.officeLocation} onChange={(e) => set("officeLocation")(e.target.value)} className={input} />
            </label>
            <label>
              Phone extension
              <input value={form.phoneExtension} onChange={(e) => set("phoneExtension")(e.target.value)} className={input} />
            </label>
            <label>
              License
              <select required value={form.licenseId} onChange={(e) => set("licenseId")(e.target.value)} className={input}>
                {opts.licenses.map((l) => (
                  <option key={l.id} value={l.id} disabled={l.available <= 0}>
                    {l.skuName} ({Math.max(0, l.available)} free)
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="col-span-2 rounded border border-slate-200 p-3" data-testid="onboarding-computer">
              <legend className="px-1 font-medium text-slate-700">Computer</legend>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => autoAssign("LAPTOP")} disabled={!!computerBusy} data-testid="auto-assign-laptop" className="flex items-center gap-1.5 rounded border border-blue-300 bg-blue-50 px-2.5 py-1.5 font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50">
                  {computerBusy === "LAPTOP" ? <Loader2 size={12} className="animate-spin" /> : <Laptop size={13} />} Auto-Assign Laptop
                </button>
                <button type="button" onClick={() => autoAssign("DESKTOP")} disabled={!!computerBusy} data-testid="auto-assign-desktop" className="flex items-center gap-1.5 rounded border border-blue-300 bg-blue-50 px-2.5 py-1.5 font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50">
                  {computerBusy === "DESKTOP" ? <Loader2 size={12} className="animate-spin" /> : <Monitor size={13} />} Auto-Assign Desktop
                </button>
                <select value={reservation?.assetId ?? ""} onChange={(e) => choose(e.target.value)} disabled={!!computerBusy} aria-label="Or choose a computer" className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5">
                  <option value="">{reservation ? `${reservation.assetTag} (reserved)` : "…or choose an available computer"}</option>
                  {opts.computers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.kind === "LAPTOP" ? "Laptop" : "Desktop"} · {c.assetTag} — {c.model} ({c.conditionRating}){c.hostname ? ` · ${c.hostname}` : ""}
                    </option>
                  ))}
                </select>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                In storage and eligible: {opts.computers.filter((c) => c.kind === "LAPTOP").length} laptop(s), {opts.computers.filter((c) => c.kind === "DESKTOP").length} desktop(s). Assigned, reserved, in-repair, retired and poor-condition computers are never offered.
              </p>
              {reservation && (
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded bg-slate-50 p-2" data-testid="reserved-computer">
                  <dt className="text-slate-500">Type</dt><dd>{reservation.kind === "LAPTOP" ? "Laptop" : "Desktop"}</dd>
                  <dt className="text-slate-500">Asset tag</dt><dd className="font-mono" data-testid="reserved-asset-tag">{reservation.assetTag}</dd>
                  <dt className="text-slate-500">Serial</dt><dd className="font-mono">{reservation.serialNumber}</dd>
                  <dt className="text-slate-500">Model</dt><dd>{reservation.manufacturer} {reservation.model}</dd>
                  <dt className="text-slate-500">Condition</dt><dd>{reservation.conditionRating}</dd>
                  <dt className="text-slate-500">Warranty</dt><dd>until {new Date(reservation.warrantyExpiration).toLocaleDateString()}</dd>
                  <dt className="text-slate-500">Location</dt><dd>{reservation.location}</dd>
                  <dt className="text-slate-500">Computer object</dt><dd>{reservation.existingDeviceId ? `existing — ${reservation.hostname} (keeps its name)` : "created at enrollment with the name below"}</dd>
                </dl>
              )}
              <label className="mt-2 block">
                Computer name
                <div className="flex gap-2">
                  <input required value={form.hostname} onChange={(e) => set("hostname")(e.target.value.toUpperCase())} readOnly={reservation?.hostnameFixed} placeholder={`e.g. ${srv("LT0241")}`} maxLength={15} data-testid="onboarding-hostname" className={`${input} font-mono read-only:bg-slate-100`} />
                  <button type="button" onClick={autofillName} disabled={!!computerBusy || reservation?.hostnameFixed} data-testid="autofill-hostname" className="flex shrink-0 items-center gap-1.5 rounded border border-slate-300 px-2.5 py-1.5 hover:bg-slate-50 disabled:opacity-50">
                    {computerBusy === "name" ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />} Autofill Next Available Name
                  </button>
                </div>
              </label>
              {computerMsg && <p role="status" data-testid="computer-message" className={`mt-2 rounded p-2 ${computerMsg.tone === "warn" ? "bg-amber-50 text-amber-800" : "bg-blue-50 text-blue-800"}`}>{computerMsg.text}</p>}
            </fieldset>
            {error && <p className="col-span-2 rounded bg-red-50 p-2 text-red-700">{error}</p>}
            <div className="col-span-2 flex justify-end gap-2">
              <button type="button" onClick={cancel} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
                Cancel
              </button>
              <button type="submit" disabled={busy || !reservation} className="flex items-center gap-1.5 rounded bg-blue-700 px-3 py-1.5 font-medium text-white hover:bg-blue-800 disabled:opacity-50">
                {busy && <Loader2 size={12} className="animate-spin" />} Start onboarding
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
