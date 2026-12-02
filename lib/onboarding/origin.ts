import { SITE } from "../site";

export function trimOrigin(o: string): string {
  return o.replace(/\/+$/, "");
}

/** Public documents must not reflect caller-controlled host headers. */
export function originOfRequest(_req: Request, fallback: string = SITE): string {
  return trimOrigin(fallback);
}
