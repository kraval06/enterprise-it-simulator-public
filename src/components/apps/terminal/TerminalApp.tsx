"use client";

import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ADMIN_WORKSTATION_ROLE, appTitle, org, srv } from "@/lib/org";

const banner = (mode: "powershell" | "cmd") =>
  mode === "powershell"
    ? `Windows PowerShell — ${appTitle()}\r\nCopyright (C) ${org().name}. Simulated environment.\r\n`
    : `Microsoft Windows [Version 10.0.22631] — ${appTitle()}\r\n(c) ${org().name}. Simulated environment.\r\n`;

function prompt(mode: "powershell" | "cmd", hostname: string | null): string {
  const host = hostname ?? srv(ADMIN_WORKSTATION_ROLE);
  if (mode === "powershell") return `PS ${host}> `;
  return `${host}:\\> `;
}

export default function TerminalApp({ mode }: { mode: "powershell" | "cmd" }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const lineRef = useRef("");
  const hostnameRef = useRef<string | null>(null);
  const historyRef = useRef<string[]>([]);
  const historyIndexRef = useRef(0);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'SF Mono', Menlo, Consolas, monospace",
      theme: { background: "#0c0c0c", foreground: "#e5e5e5" },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    fitAddon.fit();
    termRef.current = term;

    term.write(banner(mode));
    term.write(`\r\n${prompt(mode, hostnameRef.current)}`);

    async function submitLine() {
      const input = lineRef.current;
      lineRef.current = "";
      term.write("\r\n");
      if (input.trim()) {
        historyRef.current.push(input);
        historyIndexRef.current = historyRef.current.length;
        try {
          const res = await fetch("/api/terminal/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ input, currentHostname: hostnameRef.current }),
          });
          const data = await res.json();
          if (!res.ok) {
            term.write(`${(data.error ?? "Command failed").replaceAll("\n", "\r\n")}\r\n`);
          } else {
            if (data.currentHostname !== undefined) hostnameRef.current = data.currentHostname;
            if (data.output) term.write(`${data.output.replaceAll("\n", "\r\n")}\r\n`);
          }
        } catch {
          term.write("Network error contacting the simulator backend.\r\n");
        }
      }
      term.write(`\r\n${prompt(mode, hostnameRef.current)}`);
    }

    const disposable = term.onData((data) => {
      const code = data.charCodeAt(0);
      if (data === "\r") {
        submitLine();
      } else if (code === 127) {
        // backspace
        if (lineRef.current.length > 0) {
          lineRef.current = lineRef.current.slice(0, -1);
          term.write("\b \b");
        }
      } else if (data === "\u001b[A") {
        // up arrow — previous history entry
        if (historyIndexRef.current > 0) {
          historyIndexRef.current--;
          const entry = historyRef.current[historyIndexRef.current] ?? "";
          term.write("\r" + " ".repeat(prompt(mode, hostnameRef.current).length + lineRef.current.length) + "\r");
          term.write(prompt(mode, hostnameRef.current) + entry);
          lineRef.current = entry;
        }
      } else if (data === "\u001b[B") {
        // down arrow — next history entry
        if (historyIndexRef.current < historyRef.current.length) {
          historyIndexRef.current++;
          const entry = historyRef.current[historyIndexRef.current] ?? "";
          term.write("\r" + " ".repeat(prompt(mode, hostnameRef.current).length + lineRef.current.length) + "\r");
          term.write(prompt(mode, hostnameRef.current) + entry);
          lineRef.current = entry;
        }
      } else if (code === 3) {
        // Ctrl+C
        lineRef.current = "";
        term.write("^C\r\n" + prompt(mode, hostnameRef.current));
      } else if (!data.startsWith("\u001b")) {
        lineRef.current += data;
        term.write(data);
      }
    });

    const resizeObserver = new ResizeObserver(() => fitAddon.fit());
    resizeObserver.observe(containerRef.current);

    return () => {
      disposable.dispose();
      resizeObserver.disconnect();
      term.dispose();
    };
  }, [mode]);

  return <div ref={containerRef} className="h-full w-full bg-[#0c0c0c] p-2" />;
}
