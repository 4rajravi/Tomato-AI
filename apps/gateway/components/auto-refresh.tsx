"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Re-renders the page every few seconds, e.g. while an eval run is in progress.
 * @param props.seconds - How often, default 4.
 * @returns Nothing visible.
 */
export function AutoRefresh({ seconds = 4 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return <p className="muted small">An eval is running; this page refreshes by itself.</p>;
}
