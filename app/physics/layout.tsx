import { notFound } from "next/navigation";
import { PHYSICS_ENABLED } from "@/lib/flags";

/** The physics section exists only when NEXT_PUBLIC_PHYSICS=1 at build time; otherwise every /physics page is a 404. */
export default function PhysicsLayout({ children }: { children: React.ReactNode }) {
  if (!PHYSICS_ENABLED) notFound();
  return <>{children}</>;
}
