import Link from "@/components/ui/Link";
import { EmptyState } from "@/components/ui/EmptyState";

export default function NotFound() {
  return (
    <div className="wrap section">
      <h1>Page not found</h1>
      <EmptyState title="Nothing here" action={{ label: "Browse problems", href: "/problems" }}>
        The page you asked for does not exist, or is not public. Go back to the <Link href="/">home page</Link>.
      </EmptyState>
    </div>
  );
}
