import { headers } from "next/headers";
import { originFromHeaders } from "./origin";

/** Origin of the current request, or `fallback` outside a request context (server components only). */
export async function getRequestOrigin(fallback: string): Promise<string> {
  try {
    const h = await headers();
    return originFromHeaders((n) => h.get(n)) ?? fallback;
  } catch {
    return fallback;
  }
}
