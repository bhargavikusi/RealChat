// Shared building blocks of the design system (#115): one look for every screen. The
// styles are classes in styles.css; the content security policy forbids inline styles.

import { useEffect, useId, useState, type ReactNode } from "react";

import { haptic } from "./telegram";

/** Grey placeholder blocks while a list loads. */
export function Skeletons({ count = 3, label }: { count?: number; label: string }) {
  return (
    <div className="list" role="status" aria-label={label}>
      {Array.from({ length: count }, (_, index) => (
        <span key={index} className="skeleton" />
      ))}
    </div>
  );
}

/** Nothing to show, said plainly. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children && <span>{children}</span>}
    </div>
  );
}

/** A failed load, with a way to try again. */
export function Failed({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="notice" role="alert">
      <p>{message}</p>
      <button type="button" className="link" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** A titled group of content on a screen; `level` 3 for one nested under a screen's
 * own subsections, so the heading outline stays in order. */
export function Section({ title, level = 2, children }: { title: string; level?: 2 | 3; children: ReactNode }) {
  const Heading = level === 3 ? "h3" : "h2";
  return (
    <section className="section" aria-label={title}>
      <Heading>{title}</Heading>
      {children}
    </section>
  );
}

/** A button that opens something: an icon, a title, a line under it, and a detail at
 * the end. */
export function Item({
  icon,
  tone,
  title,
  meta,
  trail,
  onClick,
}: {
  icon: ReactNode;
  tone?: "danger";
  title: ReactNode;
  meta?: ReactNode;
  trail?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" className="item" onClick={onClick}>
      <span className={tone === "danger" ? "icon-box danger" : "icon-box"} aria-hidden="true">
        {icon}
      </span>
      <span className="item-body">
        <span className="row-title">{title}</span>
        {meta && <span className="row-meta">{meta}</span>}
      </span>
      {trail && <span className="item-trail">{trail}</span>}
    </button>
  );
}

/** A square shortcut to a section. Its name is the label alone; the detail describes it. */
export function Tile({
  icon,
  label,
  detail,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  detail: string;
  onClick: () => void;
}) {
  const id = useId();
  return (
    <button type="button" className="tile" aria-label={label} aria-describedby={id} onClick={onClick}>
      <span className="icon-box" aria-hidden="true">
        {icon}
      </span>
      <span>
        <span className="tile-label">{label}</span>
        <br />
        <span className="tile-detail" id={id}>
          {detail}
        </span>
      </span>
    </button>
  );
}

/** How long a toast stays, its fade-out included. */
export const TOAST_MS = 4000;
const FADE_MS = 200;

/** An outcome to show as a toast: "ok" for something done, "error" for something that
 * wasn't. Each has its own id, so the same outcome twice shows (and ticks) twice. */
export interface Notice {
  id: number;
  text: string;
  tone: "ok" | "error";
}

let lastNotice = 0;

export function notice(text: string, tone: Notice["tone"] = "ok"): Notice {
  lastNotice += 1;
  return { id: lastNotice, text, tone };
}

/** An outcome, shown above the bottom bar for a few seconds with a haptic, then faded. */
export function Toast({ notice: shown, onClose }: { notice: Notice | null; onClose: () => void }) {
  if (!shown) return null;
  // A new outcome is a new toast: its own timer, haptic, and fade.
  return <ToastBody key={shown.id} notice={shown} onClose={onClose} />;
}

function ToastBody({ notice: shown, onClose }: { notice: Notice; onClose: () => void }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    haptic(shown.tone === "ok" ? "success" : "error");
    const fade = window.setTimeout(() => setLeaving(true), TOAST_MS - FADE_MS);
    const done = window.setTimeout(onClose, TOAST_MS);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(done);
    };
  }, [shown, onClose]);
  const classes = ["toast", shown.tone === "error" && "error", leaving && "leaving"].filter(Boolean).join(" ");
  return (
    <div className={classes} role={shown.tone === "ok" ? "status" : "alert"}>
      {shown.text}
    </div>
  );
}

/** A person's initials in a rounded square, or a mark for a deleted account. */
export function Avatar({ name }: { name: string | null }) {
  const initials = (name ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase())
    .join("");
  return (
    <span className="avatar" aria-hidden="true">
      {initials || "—"}
    </span>
  );
}
