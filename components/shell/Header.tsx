import NavLinks from "./NavLinks";
import { BRAND, NAV } from "@/lib/site";

export default function Header() {
  return (
    <header className="top">
      <div className="wrap top-inner">
        {/* A plain link: always a full return to the top of the home page. */}
        <a href="/" className="brand" aria-label={`${BRAND}, home page`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo-mark.png" alt="" width={38} height={38} />
          <span className="brand-text">
            <b className="brand-word">{BRAND}</b>
            <span className="brand-sub">Open problems in biology</span>
          </span>
        </a>
        <nav aria-label="Primary" className="nav">
          <NavLinks items={NAV} />
        </nav>
      </div>
    </header>
  );
}
