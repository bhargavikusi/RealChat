// Shared building blocks of the design system (#115): one look for every screen. The
// styles are classes in styles.css; the content security policy forbids inline styles.

import { useEffect, useId, type ReactNode } from "react";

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

/** A titled group of content on a screen. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="section" aria-label={title}>
      <h2>{title}</h2>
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

/** How long a toast stays before it fades. */
export const TOAST_MS = 4000;

/** An outcome, shown above the bottom bar for a few seconds, with a haptic: "ok" for
 * something done, "error" for something that wasn't. */
export function Toast({
  message,
  tone = "ok",
  onClose,
}: {
  message: string | null;
  tone?: "ok" | "error";
  onClose: () => void;
}) {
  useEffect(() => {
    if (!message) return;
    haptic(tone === "ok" ? "success" : "error");
    const timer = window.setTimeout(onClose, TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [message, tone, onClose]);
  if (!message) return null;
  return (
    <div className={tone === "ok" ? "toast" : "toast error"} role={tone === "ok" ? "status" : "alert"}>
      {message}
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
