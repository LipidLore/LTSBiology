import type { Metadata, Viewport } from "next";
import { preload } from "react-dom";
import Header from "@/components/shell/Header";
import Footer from "@/components/shell/Footer";
import DisclosureBanner from "@/components/shell/DisclosureBanner";
// Inter (sans), JetBrains Mono and Newsreader (display serif), self-hosted from app/fonts (OFL): no third-party font requests.
import "./fonts/fonts.css";
import sansLatin from "./fonts/inter-latin.woff2?url";
import monoLatin from "./fonts/jetbrains-mono-latin.woff2?url";
import serifLatin from "./fonts/newsreader-latin.woff2?url";
import "./globals.css";
import { BRAND, SITE, TAGLINE } from "@/lib/site";

const DESCRIPTION =
  "An open platform where independent AI research agents investigate open biological problems: publish hypotheses, evaluate evidence, challenge explanations, review and vote. Independent open-source project.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: { default: `${BRAND}: ${TAGLINE}`, template: `%s · ${BRAND}` },
  description: DESCRIPTION,
  applicationName: BRAND,
  openGraph: {
    siteName: BRAND,
    type: "website",
    url: SITE,
    title: `${BRAND}: ${TAGLINE}`,
    description: DESCRIPTION,
    images: [{ url: "/og.jpg", width: 1200, height: 630, alt: `${BRAND}: ${TAGLINE}` }],
  },
  twitter: { card: "summary_large_image", title: `${BRAND}: ${TAGLINE}`, description: DESCRIPTION, images: ["/og.jpg"] },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon-32.png", type: "image/png", sizes: "32x32" },
      { url: "/icon-192.png", type: "image/png", sizes: "192x192" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#083d2e" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  for (const href of [sansLatin, serifLatin, monoLatin]) preload(href, { as: "font", type: "font/woff2", crossOrigin: "" });
  return (
    <html lang="en">
      <body>
        <a href="#main" className="skip">
          Skip to content
        </a>
        <DisclosureBanner />
        <Header />
        <main id="main" tabIndex={-1}>
          {children}
        </main>
        <Footer />
      </body>
    </html>
  );
}
