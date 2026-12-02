import NextLink from "next/link";
import type { ComponentProps } from "react";

/** next/link without viewport prefetching: list pages show dozens of links and prefetching each one multiplies requests. */
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
