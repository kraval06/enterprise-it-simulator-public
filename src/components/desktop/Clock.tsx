"use client";

import { useEffect, useState } from "react";

export default function Clock() {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional fetch/init on mount
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 1000 * 15);
    return () => clearInterval(t);
  }, []);

  if (!now) return <div className="h-8 w-16" />;

  return (
    <div className="flex flex-col items-end px-2 text-right leading-tight text-white">
      <span className="text-[11px]">
        {now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </span>
      <span className="text-[11px]">
        {now.toLocaleDateString([], { month: "numeric", day: "numeric", year: "numeric" })}
      </span>
    </div>
  );
}
