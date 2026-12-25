"use client";

import { usePathname } from "next/navigation";

const LINKS = [
  ["/admin", "Dashboard"],
  ["/admin/teams", "Teams"],
  ["/admin/prompts", "Prompts & evals"],
  ["/admin/traces", "Traces"],
  ["/agent", "Refund agent"],
] as const;

/**
 * The red header with the site name and links; the current page's link is highlighted.
 * @returns The header.
 */
export function Nav() {
  const path = usePathname();
  /**
   * Whether a link is the current page.
   * @param href - The link.
   * @returns true for the current page (or a page under it).
   */
  const active = (href: string) => (href === "/admin" ? path === "/admin" : path.startsWith(href));
  return (
    <header className="top">
      <div className="in">
        <a href="/" className="brand"><span className="dot" />Tomato AI</a>
        <nav>
          {LINKS.map(([href, label]) => (
            <a key={href} href={href} className={active(href) ? "on" : ""}>{label}</a>
          ))}
        </nav>
      </div>
    </header>
  );
}
