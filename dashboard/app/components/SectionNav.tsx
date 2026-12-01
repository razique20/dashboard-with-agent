"use client";
import { useEffect, useRef, useState } from "react";

const SECTIONS = [
  { id: "overview", label: "Overview" },
  { id: "actions", label: "Actions" },
  { id: "trend", label: "Month by month" },
  { id: "segments", label: "Segments" },
  { id: "list-sources", label: "List sources & channels" },
  { id: "compare", label: "Month comparison" },
  { id: "mix", label: "Mix" },
  { id: "brands", label: "Brands" },
  { id: "data-quality", label: "Data quality" },
];

/** Quick links to each dashboard section; highlights the section currently in view. */
export default function SectionNav() {
  const [active, setActive] = useState(SECTIONS[0].id);
  const clicked = useRef<string | null>(null);

  useEffect(() => {
    const offset = () => (document.querySelector(".toolbar")?.getBoundingClientRect().height ?? 0) + 24;
    const onScroll = () => {
      const line = offset() + 8;
      // The lowest section whose top has passed the line; side-by-side cards share a top,
      // so prefer the one just clicked, otherwise the left (first) one.
      let current = SECTIONS[0].id;
      let bestTop = -Infinity;
      for (const s of SECTIONS) {
        const top = document.getElementById(s.id)?.getBoundingClientRect().top;
        if (top === undefined || top > line) continue;
        if (top > bestTop + 2) { bestTop = top; current = s.id; }
        else if (Math.abs(top - bestTop) <= 2 && clicked.current === s.id) current = s.id;
      }
      // at the very bottom, the last section wins even if its top never reaches the line
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
        const last = SECTIONS.filter((s) => document.getElementById(s.id)).at(-1)?.id ?? current;
        const lastTop = document.getElementById(last)?.getBoundingClientRect().top ?? 0;
        const clickedTop = clicked.current ? document.getElementById(clicked.current)?.getBoundingClientRect().top : undefined;
        current = clickedTop !== undefined && Math.abs(clickedTop - lastTop) <= 2 ? clicked.current! : last;
      }
      setActive(current);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  const go = (id: string) => (e: React.MouseEvent) => {
    const el = document.getElementById(id);
    if (!el) return;
    e.preventDefault();
    // open a collapsed section (e.g. data quality) when jumping to it
    const panel = el.querySelector<HTMLDetailsElement>("details.collapsible");
    if (panel) panel.open = true;
    clicked.current = id;
    setActive(id);
    const toolbar = document.querySelector(".toolbar")?.getBoundingClientRect().height ?? 0;
    window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - toolbar - 16, behavior: "smooth" });
    history.replaceState(null, "", `${location.pathname}${location.search}#${id}`);
  };

  return (
    <nav aria-label="Dashboard sections" className="section-nav -mx-1 flex gap-1 overflow-x-auto">
      {SECTIONS.map((s) => (
        <a
          key={s.id}
          href={`#${s.id}`}
          onClick={go(s.id)}
          aria-current={active === s.id ? "true" : undefined}
          className="section-link"
        >
          {s.label}
        </a>
      ))}
    </nav>
  );
}
