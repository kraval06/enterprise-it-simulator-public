import { redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";

export default async function RootPage() {
  const operator = await getCurrentOperator();
  redirect(!operator ? "/login" : operator.role === "EMPLOYEE" ? "/portal" : "/desktop");
}
