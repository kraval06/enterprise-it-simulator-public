"use client";

import { createContext, useContext } from "react";

export interface OperatorInfo {
  id: string;
  username: string;
  displayName: string;
  role: "ADMIN" | "TECHNICIAN";
}

const OperatorContext = createContext<OperatorInfo | null>(null);

export function OperatorProvider({
  operator,
  children,
}: {
  operator: OperatorInfo;
  children: React.ReactNode;
}) {
  return <OperatorContext.Provider value={operator}>{children}</OperatorContext.Provider>;
}

export function useOperator(): OperatorInfo {
  const ctx = useContext(OperatorContext);
  if (!ctx) throw new Error("useOperator must be used within OperatorProvider");
  return ctx;
}
