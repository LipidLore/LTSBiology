"use client";
import { createContext, useContext } from "react";

export interface AdminApi {
  /** Call /api/v1/admin{path} with the current admin Bearer token. Throws Error(message) on non-2xx. */
  call: (path: string, init?: RequestInit) => Promise<unknown>;
  changePassword: (password: string) => Promise<void>;
}

const Ctx = createContext<AdminApi | null>(null);
export const AdminApiProvider = Ctx.Provider;
export function useAdminApi(): AdminApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("AdminApiProvider missing");
  return v;
}
