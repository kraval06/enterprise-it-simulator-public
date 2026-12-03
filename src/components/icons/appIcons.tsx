"use client";

import { createElement, useId } from "react";

/**
 * The one application icon set. Every surface that shows an app (desktop shortcuts, the
 * taskbar, Start menu, search, window title bars, and each Remote Desktop session's own
 * desktop, Start menu and taskbar) renders `<AppIcon iconKey=… />` from here, so an app
 * looks the same everywhere. All icons are inline SVG on a 32-unit grid: no external
 * assets, sharp at any size. They're drawn in the spirit of the Windows / Microsoft
 * equivalents (yellow folder, gear, blue PowerShell prompt, shield...) without copying
 * vendor artwork.
 */
export interface IconProps {
  size?: number;
  className?: string;
}

type Draw = (g: (name: string) => string) => React.ReactNode;

function svgIcon(label: string, draw: Draw, defs?: (g: (name: string) => string) => React.ReactNode) {
  function Icon({ size = 24, className }: IconProps) {
    // Gradient ids must be unique per rendered icon, and safe inside url(#...).
    const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const g = (name: string) => `${name}-${uid}`;
    return (
      <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden focusable="false" data-icon={label}>
        {defs && <defs>{defs(g)}</defs>}
        {draw(g)}
      </svg>
    );
  }
  Icon.displayName = `Icon(${label})`;
  return Icon;
}

const lin = (id: string, a: string, b: string, x2 = "0", y2 = "1") => (
  <linearGradient id={id} x1="0" y1="0" x2={x2} y2={y2}>
    <stop offset="0" stopColor={a} />
    <stop offset="1" stopColor={b} />
  </linearGradient>
);

// ── Microsoft / Windows tools ─────────────────────────────────────────────────

const FileExplorer = svgIcon(
  "file-explorer",
  (g) => (
    <>
      <path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h6.6l2.6 2.6H26.5A2.5 2.5 0 0 1 29 11.1V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z" fill={`url(#${g("back")})`} />
      <path d="M3 13.2A2.2 2.2 0 0 1 5.2 11h21.6a2.2 2.2 0 0 1 2.2 2.2V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24z" fill={`url(#${g("front")})`} />
      <rect x="3" y="20.5" width="26" height="2.6" fill="#1E88E5" opacity=".9" />
    </>
  ),
  (g) => (
    <>
      {lin(g("back"), "#F5B700", "#E09B00")}
      {lin(g("front"), "#FFD54F", "#FFC107")}
    </>
  )
);

const Settings = svgIcon(
  "settings",
  (g) => (
    <>
      <path
        d="M16 3.5l2.2.3.8 3a9.5 9.5 0 0 1 2.4 1.4l3-.9 1.6 1.6 1.1 1.9-2.2 2.2c.2.9.3 1.9.2 2.8l2.3 2.1-1 2-1.4 1.8-3-.8a9.4 9.4 0 0 1-2.4 1.4l-.7 3-2.2.4-2.2-.4-.8-3a9.4 9.4 0 0 1-2.4-1.4l-3 .9-1.5-1.7-1.2-1.9 2.3-2.2a9.6 9.6 0 0 1-.1-2.8L3.2 12.1l1-2 1.4-1.8 3 .8A9.5 9.5 0 0 1 11 7.7l.8-3z"
        fill={`url(#${g("gear")})`}
      />
      <circle cx="16" cy="16" r="5" fill="#1F2937" />
      <circle cx="16" cy="16" r="3" fill={`url(#${g("hub")})`} />
    </>
  ),
  (g) => (
    <>
      {lin(g("gear"), "#9CA3AF", "#4B5563")}
      {lin(g("hub"), "#60A5FA", "#2563EB")}
    </>
  )
);

const TaskManager = svgIcon(
  "task-manager",
  (g) => (
    <>
      <rect x="3" y="4" width="26" height="24" rx="4" fill={`url(#${g("bg")})`} />
      <rect x="6" y="8" width="20" height="16" rx="1.5" fill="#F8FAFC" />
      <path d="M6.5 19h4l2-6 3 9 2.5-11 2.4 8h5.1" fill="none" stroke="#16A34A" strokeWidth="1.9" strokeLinejoin="round" strokeLinecap="round" />
    </>
  ),
  (g) => lin(g("bg"), "#22C55E", "#15803D")
);

const NetworkConnections = svgIcon(
  "network-connections",
  (g) => (
    <>
      <circle cx="16" cy="13" r="10" fill={`url(#${g("globe")})`} />
      <ellipse cx="16" cy="13" rx="4.2" ry="10" fill="none" stroke="#E0F2FE" strokeWidth="1.2" />
      <path d="M6 13h20M7.5 8h17M7.5 18h17" stroke="#E0F2FE" strokeWidth="1.2" />
      <rect x="11" y="23" width="10" height="6" rx="1" fill="#334155" />
      <path d="M13 25h1.5M15.3 25h1.5M17.6 25h1.5" stroke="#FDE047" strokeWidth="1.2" />
    </>
  ),
  (g) => lin(g("globe"), "#38BDF8", "#1D4ED8")
);

const DeviceManager = svgIcon(
  "device-manager",
  (g) => (
    <>
      <rect x="3" y="5" width="22" height="15" rx="2" fill="#334155" />
      <rect x="5" y="7" width="18" height="11" rx="1" fill={`url(#${g("scr")})`} />
      <rect x="11" y="20" width="6" height="3" fill="#475569" />
      <rect x="7.5" y="23" width="13" height="2" rx="1" fill="#64748B" />
      <rect x="17" y="14" width="12" height="12" rx="1.5" fill="#15803D" />
      <rect x="20" y="17" width="6" height="6" rx=".8" fill="#86EFAC" />
      <path d="M19 13.5v1.5M23 13.5v1.5M27 13.5v1.5M19 26v1.5M23 26v1.5M27 26v1.5" stroke="#CBD5E1" strokeWidth="1.2" />
    </>
  ),
  (g) => lin(g("scr"), "#60A5FA", "#1D4ED8")
);

const Services = svgIcon("services", () => (
  <>
    <circle cx="12" cy="13" r="7.5" fill="#64748B" />
    <circle cx="12" cy="13" r="7.5" fill="none" stroke="#475569" strokeWidth="3" strokeDasharray="2.6 2.3" />
    <circle cx="12" cy="13" r="2.6" fill="#E2E8F0" />
    <circle cx="22" cy="22" r="6" fill="#2563EB" />
    <circle cx="22" cy="22" r="6" fill="none" stroke="#1D4ED8" strokeWidth="2.6" strokeDasharray="2.2 2" />
    <circle cx="22" cy="22" r="2.1" fill="#DBEAFE" />
  </>
));

const WindowsSecurity = svgIcon(
  "windows-security",
  (g) => (
    <>
      <path d="M16 3l11 4v8.2c0 7-4.7 11.6-11 13.8C9.7 26.8 5 22.2 5 15.2V7z" fill={`url(#${g("sh")})`} />
      <path d="M16 3l11 4v8.2c0 7-4.7 11.6-11 13.8z" fill="#1E40AF" opacity=".35" />
      <path d="M10 12h12M10 16h12M10 20h12M13 12v4M19 12v4M16 16v4M12 20v3M20 20v3" stroke="#F87171" strokeWidth="1.3" />
    </>
  ),
  (g) => lin(g("sh"), "#3B82F6", "#1E3A8A")
);

const EventViewer = svgIcon("event-viewer", () => (
  <>
    <rect x="5" y="3" width="18" height="24" rx="2" fill="#F1F5F9" stroke="#94A3B8" />
    <path d="M9 9h10M9 13h10M9 17h6" stroke="#64748B" strokeWidth="1.4" strokeLinecap="round" />
    <path d="M22 15l7 12.5H15z" fill="#FACC15" stroke="#CA8A04" strokeLinejoin="round" />
    <path d="M22 19.5v4" stroke="#1F2937" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="22" cy="25.6" r=".95" fill="#1F2937" />
  </>
));

const DiskManagement = svgIcon(
  "disk-management",
  (g) => (
    <>
      <rect x="3" y="9" width="26" height="14" rx="3" fill={`url(#${g("hd")})`} />
      <rect x="3" y="18" width="26" height="5" rx="2" fill="#475569" />
      <circle cx="24.5" cy="20.5" r="1.3" fill="#4ADE80" />
      <path d="M6 13h13" stroke="#E2E8F0" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  (g) => lin(g("hd"), "#94A3B8", "#64748B")
);

const RegistryEditor = svgIcon("registry-editor", () => (
  <>
    {[
      [6, 14, "#2563EB"],
      [16, 14, "#0EA5E9"],
      [11, 5, "#22D3EE"],
    ].map(([x, y, c]) => (
      <g key={`${x}${y}`}>
        <path d={`M${x} ${+y + 3}l5-3 5 3v6l-5 3-5-3z`} fill={c as string} />
        <path d={`M${x} ${+y + 3}l5 3 5-3M${+x + 5} ${+y + 6}v6`} fill="none" stroke="#fff" strokeOpacity=".6" />
      </g>
    ))}
  </>
));

const SystemTools = svgIcon("system-tools", () => (
  <>
    <rect x="3" y="11" width="26" height="16" rx="2.5" fill="#DC2626" />
    <rect x="3" y="11" width="26" height="5" rx="2.5" fill="#B91C1C" />
    <path d="M12 11V8a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v3" fill="none" stroke="#7F1D1D" strokeWidth="2" />
    <rect x="13.5" y="14.5" width="5" height="3.5" rx="1" fill="#FDE68A" />
    <path d="M8 21.5h5M19 21.5h5" stroke="#FCA5A5" strokeWidth="1.4" strokeLinecap="round" />
  </>
));

const HardwareDiagnostics = svgIcon("hardware-diagnostics", () => (
  <>
    <rect x="4" y="6" width="24" height="20" rx="3" fill="#0F766E" />
    <rect x="8" y="10" width="16" height="12" rx="1.5" fill="#134E4A" />
    <path d="M8.5 16.5h4l1.8-4 2.7 8 2-5h4.5" fill="none" stroke="#5EEAD4" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" />
    <path d="M4 11h-1.5M4 16h-1.5M4 21h-1.5M28 11h1.5M28 16h1.5M28 21h1.5" stroke="#94A3B8" strokeWidth="1.4" />
  </>
));

const PowerShell = svgIcon(
  "powershell",
  (g) => (
    <>
      <path d="M7.4 5h21.3c1 0 1.6.9 1.3 1.8l-5.5 19.4a2.2 2.2 0 0 1-2.1 1.8H1.3C.3 28-.3 27.1 0 26.2L5.4 6.8A2.2 2.2 0 0 1 7.4 5z" fill={`url(#${g("ps")})`} />
      <path d="M8 10.5l7 5.5-9 6" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M14.5 22.5h7" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
    </>
  ),
  (g) => lin(g("ps"), "#3B82F6", "#1E3A8A", "1", "1")
);

const CommandPrompt = svgIcon("command-prompt", () => (
  <>
    <rect x="2.5" y="5" width="27" height="22" rx="2.5" fill="#0B0F14" stroke="#4B5563" />
    <rect x="2.5" y="5" width="27" height="4" rx="2" fill="#374151" />
    <text x="5" y="20.5" fontFamily="Consolas, ui-monospace, monospace" fontSize="8.5" fontWeight="700" fill="#E5E7EB">C:\&gt;</text>
    <rect x="21.5" y="19" width="4" height="1.6" fill="#E5E7EB" />
  </>
));

const RemoteDesktop = svgIcon(
  "remote-desktop",
  (g) => (
    <>
      <rect x="2" y="5" width="24" height="17" rx="2" fill="#1E293B" />
      <rect x="4" y="7" width="20" height="13" rx="1" fill={`url(#${g("scr")})`} />
      <rect x="11" y="22" width="6" height="3" fill="#334155" />
      <rect x="7" y="25" width="14" height="2" rx="1" fill="#475569" />
      <circle cx="24.5" cy="21.5" r="6.5" fill="#fff" />
      <circle cx="24.5" cy="21.5" r="5.5" fill="#0EA5E9" />
      <path d="M21.5 20.3h5.4l-1.8-1.8M27.5 22.7h-5.4l1.8 1.8" fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  (g) => lin(g("scr"), "#60A5FA", "#1D4ED8", "1", "1")
);

// ── Microsoft cloud admin centers ─────────────────────────────────────────────

const EntraId = svgIcon(
  "entra-id",
  (g) => (
    <>
      <path d="M16 2.5L3 19.5l13 10 13-10z" fill={`url(#${g("a")})`} />
      <path d="M16 2.5l13 17-13 10z" fill={`url(#${g("b")})`} />
      <path d="M16 2.5L9 19.5l7 10 7-10z" fill="#fff" opacity=".18" />
      <circle cx="16" cy="18" r="3.4" fill="#fff" opacity=".9" />
    </>
  ),
  (g) => (
    <>
      {lin(g("a"), "#22D3EE", "#2563EB", "1", "1")}
      {lin(g("b"), "#3B82F6", "#1E3A8A", "1", "1")}
    </>
  )
);

const Intune = svgIcon(
  "intune",
  (g) => (
    <>
      <rect x="2" y="6" width="21" height="14" rx="1.8" fill={`url(#${g("lap")})`} />
      <rect x="4" y="8" width="17" height="10" rx="1" fill="#E0E7FF" />
      <path d="M0.5 21h24l-1.5 2.2H2z" fill="#4F46E5" />
      <rect x="20" y="11" width="10" height="17" rx="2" fill="#312E81" />
      <rect x="21.3" y="12.8" width="7.4" height="12.4" rx=".8" fill={`url(#${g("ph")})`} />
      <path d="M8.5 13.2l2.3 2.3 4.6-4.6" fill="none" stroke="#4F46E5" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  (g) => (
    <>
      {lin(g("lap"), "#818CF8", "#4338CA")}
      {lin(g("ph"), "#A5B4FC", "#6366F1")}
    </>
  )
);

const ActiveDirectory = svgIcon(
  "active-directory",
  (g) => (
    <>
      <rect x="3" y="3" width="26" height="26" rx="4" fill={`url(#${g("bg")})`} />
      <rect x="12" y="6" width="8" height="5" rx="1" fill="#FDE68A" />
      <path d="M16 11v4M9 15h14M9 15v3M23 15v3M16 15v3" stroke="#BFDBFE" strokeWidth="1.4" />
      <circle cx="9" cy="20.5" r="2.2" fill="#fff" />
      <path d="M5.5 26a3.5 3.5 0 0 1 7 0z" fill="#fff" />
      <circle cx="16" cy="20.5" r="2.2" fill="#fff" />
      <path d="M12.5 26a3.5 3.5 0 0 1 7 0z" fill="#fff" />
      <rect x="20.5" y="18.5" width="5" height="4.3" rx=".6" fill="#E2E8F0" />
      <rect x="22" y="22.8" width="2" height="1.5" fill="#E2E8F0" />
      <rect x="20.5" y="24.3" width="5" height="1.2" rx=".4" fill="#E2E8F0" />
    </>
  ),
  (g) => lin(g("bg"), "#2563EB", "#1E3A8A")
);

// ── Line-of-business apps ────────────────────────────────────────────────────────

const ServiceDesk = svgIcon(
  "service-desk",
  (g) => (
    <>
      <rect x="3" y="3" width="26" height="26" rx="6" fill={`url(#${g("bg")})`} />
      <path d="M9 17v-2a7 7 0 0 1 14 0v2" fill="none" stroke="#fff" strokeWidth="2.2" />
      <rect x="7" y="15.5" width="4" height="7" rx="1.6" fill="#fff" />
      <rect x="21" y="15.5" width="4" height="7" rx="1.6" fill="#fff" />
      <path d="M23 22.5c0 2.5-2.5 3.5-5.5 3.5" fill="none" stroke="#fff" strokeWidth="1.6" />
      <rect x="15.5" y="24.6" width="3.5" height="2.6" rx="1.2" fill="#FDE68A" />
    </>
  ),
  (g) => lin(g("bg"), "#F97316", "#C2410C", "1", "1")
);

const MajorIncident = svgIcon("major-incident", () => (
  <>
    <path d="M16 3l13.5 24h-27z" fill="#DC2626" stroke="#991B1B" strokeLinejoin="round" />
    <path d="M16 11v8" stroke="#fff" strokeWidth="2.8" strokeLinecap="round" />
    <circle cx="16" cy="23" r="1.7" fill="#fff" />
  </>
));

const EmployeeDirectory = svgIcon(
  "employee-directory",
  (g) => (
    <>
      <rect x="4" y="4" width="22" height="25" rx="2.5" fill={`url(#${g("bg")})`} />
      <rect x="26" y="8" width="3" height="4" rx="1" fill="#0D9488" />
      <rect x="26" y="14" width="3" height="4" rx="1" fill="#14B8A6" />
      <rect x="26" y="20" width="3" height="4" rx="1" fill="#2DD4BF" />
      <circle cx="15" cy="13" r="4" fill="#fff" />
      <path d="M8 24.5a7 7 0 0 1 14 0z" fill="#fff" />
    </>
  ),
  (g) => lin(g("bg"), "#14B8A6", "#0F766E")
);

const AssetManagement = svgIcon("asset-management", () => (
  <>
    <path d="M3 10l13-6 13 6v13l-13 6-13-6z" fill="#D97706" />
    <path d="M3 10l13 6 13-6" fill="none" stroke="#92400E" strokeWidth="1.2" />
    <path d="M16 16v13" stroke="#92400E" strokeWidth="1.2" />
    <path d="M3 10l13 6v13L3 23z" fill="#B45309" />
    <path d="M9.5 7l13 6" stroke="#FCD34D" strokeWidth="2.4" />
    <path d="M18.5 20.5l8-3.7v6l-8 3.7z" fill="#fff" />
    <path d="M20 21.2v4.2M21.4 20.6v4.2M22.4 20.1v4.2M23.8 19.5v4.2M25 18.9v4.2" stroke="#1F2937" strokeWidth=".8" />
  </>
));

const KnowledgeBase = svgIcon("knowledge-base", () => (
  <>
    <path d="M16 8c-3-2.4-7.5-3-12-2v19c4.5-1 9-.4 12 2z" fill="#16A34A" />
    <path d="M16 8c3-2.4 7.5-3 12-2v19c-4.5-1-9-.4-12 2z" fill="#22C55E" />
    <path d="M7 10.5c2-.3 4.2 0 6 .8M7 14.5c2-.3 4.2 0 6 .8M19 11.3c1.8-.8 4-1.1 6-.8M19 15.3c1.8-.8 4-1.1 6-.8" stroke="#DCFCE7" strokeWidth="1.2" strokeLinecap="round" />
    <circle cx="24.5" cy="23.5" r="5" fill="#FACC15" stroke="#A16207" />
    <path d="M24.5 21v2.6M24.5 25.6v.4" stroke="#713F12" strokeWidth="1.6" strokeLinecap="round" />
  </>
));

const NetworkAdmin = svgIcon("network-admin", () => (
  <>
    <path d="M16 8.5L7 22M16 8.5L25 22M7 22h18M16 8.5V22" stroke="#94A3B8" strokeWidth="1.6" />
    <rect x="11" y="3" width="10" height="7" rx="1.5" fill="#0284C7" />
    <path d="M13 6.5h6" stroke="#BAE6FD" strokeWidth="1.2" />
    <circle cx="7" cy="23" r="4.5" fill="#16A34A" />
    <circle cx="25" cy="23" r="4.5" fill="#7C3AED" />
    <circle cx="16" cy="23" r="4.5" fill="#F59E0B" />
  </>
));

const NetworkMonitor = svgIcon("network-monitor", () => (
  <>
    <rect x="3" y="4" width="26" height="19" rx="2.5" fill="#0F172A" />
    <path d="M6 16h4l2.5-6 4 10 3-7 2 3H26" stroke="#34D399" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="25" cy="8" r="2" fill="#F87171" />
    <rect x="12" y="23" width="8" height="3" fill="#475569" />
    <rect x="8" y="26" width="16" height="2.5" rx="1" fill="#64748B" />
  </>
));

const FileServerManager = svgIcon("file-server-manager", () => (
  <>
    <rect x="4" y="3" width="14" height="26" rx="2" fill="#334155" />
    <path d="M7 8h8M7 12h8M7 16h8" stroke="#94A3B8" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="8" cy="24" r="1.3" fill="#4ADE80" />
    <path d="M14 15.5a2 2 0 0 1 2-2h4.2l1.8 1.8H27a2 2 0 0 1 2 2V27a2 2 0 0 1-2 2H16a2 2 0 0 1-2-2z" fill="#FBBF24" />
    <path d="M14 19a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H16a2 2 0 0 1-2-2z" fill="#FCD34D" />
    <path d="M19 23.5h6" stroke="#B45309" strokeWidth="1.4" strokeLinecap="round" />
  </>
));

const PrinterManagement = svgIcon("printer-management", () => (
  <>
    <rect x="9" y="3" width="14" height="9" rx="1" fill="#fff" stroke="#94A3B8" />
    <rect x="3" y="11" width="26" height="12" rx="2.5" fill="#475569" />
    <circle cx="24.5" cy="15" r="1.2" fill="#4ADE80" />
    <rect x="8" y="19" width="16" height="10" rx="1" fill="#fff" stroke="#94A3B8" />
    <path d="M11 22.5h10M11 25.5h7" stroke="#3B82F6" strokeWidth="1.3" strokeLinecap="round" />
  </>
));

const Training = svgIcon("training", () => (
  <>
    <path d="M16 5L1.5 12 16 19l14.5-7z" fill="#1E293B" />
    <path d="M7.5 15v6c0 2.5 4 4.5 8.5 4.5s8.5-2 8.5-4.5v-6L16 19z" fill="#334155" />
    <path d="M27 13v8" stroke="#FACC15" strokeWidth="1.6" />
    <circle cx="27" cy="22.5" r="1.8" fill="#FACC15" />
  </>
));

const AuditLog = svgIcon("audit-log", () => (
  <>
    <rect x="5" y="5" width="20" height="24" rx="2" fill="#FEF3C7" stroke="#D97706" />
    <rect x="10" y="3" width="10" height="4.5" rx="1.2" fill="#B45309" />
    <path d="M9 13l1.5 1.5 3-3M9 19l1.5 1.5 3-3" fill="none" stroke="#16A34A" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M15.5 13h6M15.5 19h6" stroke="#92400E" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="24" cy="24" r="4.6" fill="#fff" stroke="#475569" strokeWidth="1.6" />
    <path d="M27.3 27.3l2.7 2.7" stroke="#475569" strokeWidth="2.2" strokeLinecap="round" />
  </>
));

const AdminPanel = svgIcon(
  "admin-panel",
  (g) => (
    <>
      <rect x="3" y="4" width="26" height="20" rx="2.5" fill={`url(#${g("bg")})`} />
      <path d="M8 9v10M14 9v10M20 9v10" stroke="#BFDBFE" strokeWidth="1.4" />
      <rect x="6" y="11" width="4" height="2.6" rx=".6" fill="#fff" />
      <rect x="12" y="15" width="4" height="2.6" rx=".6" fill="#fff" />
      <rect x="18" y="10" width="4" height="2.6" rx=".6" fill="#fff" />
      <path d="M23.5 15l5 2v3.6c0 3.2-2.1 5.3-5 6.4-2.9-1.1-5-3.2-5-6.4V17z" fill="#F59E0B" stroke="#fff" />
    </>
  ),
  (g) => lin(g("bg"), "#3B82F6", "#1E40AF")
);

// ── Installed software (on remote computers) ──────────────────────────────────

const Outlook = svgIcon(
  "outlook",
  (g) => (
    <>
      <rect x="12" y="5" width="18" height="22" rx="2" fill={`url(#${g("bg")})`} />
      <path d="M12 12l9 6 9-6" fill="none" stroke="#BFDBFE" strokeWidth="1.4" />
      <rect x="2" y="8" width="16" height="16" rx="2" fill="#0F5BB5" />
      <ellipse cx="10" cy="16" rx="4" ry="4.8" fill="none" stroke="#fff" strokeWidth="2.2" />
    </>
  ),
  (g) => lin(g("bg"), "#38BDF8", "#0369A1")
);

const officeLetter = (name: string, letter: string, back: [string, string], tile: string) =>
  svgIcon(
    name,
    (g) => (
      <>
        <rect x="12" y="5" width="18" height="22" rx="2" fill={`url(#${g("bg")})`} />
        <path d="M18 10.5h9M18 15h9M18 19.5h9M18 24h9" stroke="#fff" strokeOpacity=".45" strokeWidth="1.3" />
        <rect x="2" y="8" width="16" height="16" rx="2" fill={tile} />
        <text x="10" y="20.2" textAnchor="middle" fontFamily="Segoe UI, Arial, sans-serif" fontSize="11" fontWeight="700" fill="#fff">{letter}</text>
      </>
    ),
    (g) => lin(g("bg"), back[0], back[1])
  );

const Word = officeLetter("word", "W", ["#60A5FA", "#1D4ED8"], "#1E40AF");
const Excel = officeLetter("excel", "X", ["#4ADE80", "#15803D"], "#166534");
const ProjectApp = officeLetter("project", "P", ["#4ADE80", "#047857"], "#065F46");

const Teams = svgIcon(
  "teams",
  (g) => (
    <>
      <circle cx="24" cy="8" r="3.4" fill="#7B83EB" />
      <rect x="18.5" y="12.5" width="12" height="12" rx="4" fill="#7B83EB" />
      <circle cx="16" cy="7" r="4.2" fill="#5059C9" />
      <rect x="9" y="11.5" width="15" height="16" rx="3.5" fill={`url(#${g("bg")})`} />
      <rect x="2" y="9" width="15" height="15" rx="2" fill="#4B53BC" />
      <path d="M5.5 13h8M9.5 13v8" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
    </>
  ),
  (g) => lin(g("bg"), "#7B83EB", "#5059C9")
);

const OneDrive = svgIcon("onedrive", () => (
  <>
    <path d="M12.5 11a8 8 0 0 1 14.6 3.5A5.5 5.5 0 0 1 26 25.5H11z" fill="#0364B8" />
    <path d="M8.5 25.5A6.5 6.5 0 0 1 7.9 12.6a8 8 0 0 1 12.3 2.6L26 25.5z" fill="#0F78D4" />
    <path d="M8.5 25.5a6.5 6.5 0 0 1-2.6-12.4l14.3 2.1L26 25.5z" fill="#28A8EA" />
  </>
));

const Microsoft365 = svgIcon(
  "microsoft-365",
  (g) => (
    <>
      <path d="M13 3.5c2.2-1.4 5-.9 6.6 1l7.6 9c1.2 1.4 1.2 3.4 0 4.8l-4.4 5.2-11-13z" fill={`url(#${g("a")})`} />
      <path d="M11.8 10.5l11 13-3.4 4c-1.6 1.9-4.4 2.4-6.6 1L5 23.7C3 22.4 2.2 20 3 17.8z" fill={`url(#${g("b")})`} />
      <path d="M13 3.5L5 8.5C3.4 9.5 2.8 11.4 3 13.2v4.6l8.8-7.3z" fill={`url(#${g("c")})`} />
    </>
  ),
  (g) => (
    <>
      {lin(g("a"), "#F97316", "#DB2777", "1", "1")}
      {lin(g("b"), "#7C3AED", "#2563EB", "1", "1")}
      {lin(g("c"), "#EF4444", "#C026D3", "0", "1")}
    </>
  )
);

const Chrome = svgIcon("chrome", () => (
  <>
    <circle cx="16" cy="16" r="13.5" fill="#22C55E" />
    <path d="M16 2.5a13.5 13.5 0 0 1 11.7 6.75H16a6.75 6.75 0 0 0-5.85 3.4L4.3 9.25A13.5 13.5 0 0 1 16 2.5z" fill="#EF4444" />
    <path d="M27.7 9.25A13.5 13.5 0 0 1 16 29.5l5.85-10.1A6.75 6.75 0 0 0 21.85 12.6z" fill="#FACC15" />
    <circle cx="16" cy="16" r="6.3" fill="#fff" />
    <circle cx="16" cy="16" r="4.9" fill="#3B82F6" />
  </>
));

const Slack = svgIcon("slack", () => (
  <>
    <rect x="12" y="2.5" width="5" height="13" rx="2.5" fill="#36C5F0" />
    <rect x="2.5" y="15" width="13" height="5" rx="2.5" fill="#E01E5A" />
    <rect x="15" y="16.5" width="5" height="13" rx="2.5" fill="#ECB22E" />
    <rect x="16.5" y="12" width="13" height="5" rx="2.5" fill="#2EB67D" />
  </>
));

const Zoom = svgIcon("zoom", () => (
  <>
    <rect x="2.5" y="2.5" width="27" height="27" rx="8" fill="#2D8CFF" />
    <rect x="7" y="11" width="12.5" height="10" rx="2.5" fill="#fff" />
    <path d="M20.5 14.5l4.5-3v9l-4.5-3z" fill="#fff" />
  </>
));

const AcrobatReader = svgIcon("acrobat-reader", () => (
  <>
    <rect x="3" y="3" width="26" height="26" rx="6" fill="#DC2626" />
    <path d="M9 23c2.5-4 4.5-9 4.5-13 0-1.5 1.5-1.5 1.5 0 0 4 3.5 8.5 8 10 1.2.4 1 1.6-.2 1.4-5-.8-10 .2-13.4 2.6" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinejoin="round" />
  </>
));

const PowerBi = svgIcon("power-bi", () => (
  <>
    <rect x="17" y="4" width="8" height="24" rx="2" fill="#E8B400" />
    <rect x="11.5" y="10" width="8" height="18" rx="2" fill="#F2C811" />
    <rect x="6" y="16" width="8" height="12" rx="2" fill="#FCD34D" />
  </>
));

const CreativeCloud = svgIcon("creative-cloud", () => (
  <>
    <rect x="3" y="3" width="26" height="26" rx="6" fill="#DA1F26" />
    <path d="M12.5 12a4 4 0 1 0 0 8c3.5 0 3.5-8 7-8a4 4 0 1 1 0 8" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
  </>
));

const GenericApp = svgIcon("application", () => (
  <>
    <rect x="3" y="5" width="26" height="22" rx="2.5" fill="#E2E8F0" stroke="#64748B" />
    <rect x="3" y="5" width="26" height="5" rx="2" fill="#64748B" />
    <rect x="7" y="14" width="8" height="9" rx="1" fill="#93C5FD" />
    <path d="M18 15h7M18 19h7M18 23h4" stroke="#94A3B8" strokeWidth="1.4" strokeLinecap="round" />
  </>
));

/** Every icon by key. Main-desktop apps use their AppId; remote tools use `remote:<id>`. */
export const APP_ICONS = {
  // main desktop apps (AppId)
  "employee-directory": EmployeeDirectory,
  "service-desk": ServiceDesk,
  "audit-log": AuditLog,
  "active-directory": ActiveDirectory,
  "entra-id": EntraId,
  intune: Intune,
  "asset-management": AssetManagement,
  "knowledge-base": KnowledgeBase,
  powershell: PowerShell,
  cmd: CommandPrompt,
  "remote-desktop": RemoteDesktop,
  "network-admin": NetworkAdmin,
  "printer-management": PrinterManagement,
  "network-monitor": NetworkMonitor,
  "file-server-manager": FileServerManager,
  training: Training,
  "admin-panel": AdminPanel,
  "major-incident": MajorIncident,
  // Windows tools inside a remote session
  "remote:settings": Settings,
  "remote:explorer": FileExplorer,
  "remote:taskmanager": TaskManager,
  "remote:network": NetworkConnections,
  "remote:devicemanager": DeviceManager,
  "remote:services": Services,
  "remote:firewall": WindowsSecurity,
  "remote:eventviewer": EventViewer,
  "remote:disks": DiskManagement,
  "remote:registry": RegistryEditor,
  "remote:systemtools": SystemTools,
  "remote:hardware": HardwareDiagnostics,
  "remote:powershell": PowerShell,
  "remote:cmd": CommandPrompt,
  // installed software
  outlook: Outlook,
  word: Word,
  excel: Excel,
  teams: Teams,
  onedrive: OneDrive,
  "microsoft-365": Microsoft365,
  chrome: Chrome,
  slack: Slack,
  zoom: Zoom,
  "acrobat-reader": AcrobatReader,
  "power-bi": PowerBi,
  "creative-cloud": CreativeCloud,
  project: ProjectApp,
  application: GenericApp,
} satisfies Record<string, React.ComponentType<IconProps>>;

export type AppIconKey = keyof typeof APP_ICONS;

export function iconFor(key: string): React.ComponentType<IconProps> {
  return (APP_ICONS as Record<string, React.ComponentType<IconProps>>)[key] ?? GenericApp;
}

export function AppIcon({ iconKey, size = 24, className }: { iconKey: string } & IconProps) {
  // A lookup in a static table, not a component created during render.
  return createElement(iconFor(iconKey), { size, className });
}
