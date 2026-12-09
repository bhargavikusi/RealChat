import { BarChart3, FileClock, Flag, SlidersHorizontal, Users } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiError, getJson, type Failure, type Me, type QueueItem } from "./api";
import { REASONS } from "./labels";
import { Empty, Failed, Item, Section, Skeletons, Tile } from "./ui";

/** How long ago, in one short unit: "12 min", "5 h", "2 d". */
export function age(iso: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

// The most reports the queue returns (`review.QUEUE_LIMIT` on the server). With that
// many, there may be more: the count says so. Urgent reports and the oldest come first,
// so the urgent count and the oldest wait are right either way.
export const QUEUE_LIMIT = 100;

export type AdminSection = "users" | "analytics" | "settings" | "audit";

export const ADMIN_SECTIONS: { section: AdminSection; label: string; detail: string; icon: typeof Users }[] = [
  { section: "users", label: "Users", detail: "Browse and filter accounts", icon: Users },
  { section: "analytics", label: "Analytics", detail: "Growth, moderation, revenue", icon: BarChart3 },
  { section: "settings", label: "Settings", detail: "Prices, limits, retention", icon: SlidersHorizontal },
  { section: "audit", label: "Audit log", detail: "Every admin action", icon: FileClock },
];

interface Props {
  launchData: string;
  me: Me;
  onOpenReport: (reportId: number) => void;
  onOpenQueue: () => void;
  onOpenSection: (section: AdminSection) => void;
  onFailure: (failure: Failure) => void;
}

/** The first screen: what needs attention now, and the way to each section. */
export function HomeView({ launchData, me, onOpenReport, onOpenQueue, onOpenSection, onFailure }: Props) {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Wait times count up while Home stays open.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    getJson<QueueItem[]>("/api/moderation/reports", launchData)
      .then((loaded) => {
        if (!active) return;
        setNow(Date.now()); // ages from when the reports arrived, not when Home opened
        setItems(loaded);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = error instanceof ApiError ? error.failure : "error";
        if (failure === "reopen" || failure === "denied") onFailure(failure);
        else setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [launchData, onFailure, attempt]);

  const urgent = items?.filter((item) => item.urgent).length ?? 0;
  const full = (items?.length ?? 0) >= QUEUE_LIMIT;
  const count = full ? `${QUEUE_LIMIT}+` : String(items?.length ?? 0);
  const oldest = items?.reduce<string | null>(
    (found, item) => (found === null || item.created_at < found ? item.created_at : found),
    null,
  );

  return (
    <section className="screen" aria-label="Home">
      {failed && (
        <Failed
          message="The reports couldn't be loaded."
          onRetry={() => {
            setFailed(false);
            setAttempt((count) => count + 1);
          }}
        />
      )}
      {items === null && !failed && <span className="skeleton short" role="status" aria-label="Loading reports" />}
      {items !== null && (
        <div className="hero" aria-label="Open reports now">
          <div className="hero-top">
            <div className="hero-figure">
              <strong>{count}</strong>
              <span>{items.length === 1 ? "open report" : "open reports"}</span>
            </div>
            {urgent > 0 && <span className="chip danger">{urgent} urgent</span>}
          </div>
          <div className="hero-bottom">
            <span>{oldest ? `Oldest waiting ${age(oldest, now)}` : "Nothing waiting"}</span>
            {items.length > 0 && (
              <button type="button" className="hero-action" onClick={onOpenQueue}>
                Review now
              </button>
            )}
          </div>
        </div>
      )}

      <Section title="Needs attention">
        {items === null && !failed && <Skeletons count={2} label="Loading reports" />}
        {items?.length === 0 && <Empty title="All clear">No open reports right now.</Empty>}
        {items && items.length > 0 && (
          <ul className="list">
            {items.slice(0, 3).map((item) => (
              <li key={item.id}>
                <Item
                  icon={<Flag size={20} />}
                  tone={item.urgent ? "danger" : undefined}
                  title={
                    <>
                      {item.urgent && <span className="chip danger">Urgent</span>}{" "}
                      {REASONS[item.reason] ?? item.reason}
                    </>
                  }
                  meta={`${item.kind === "chat" ? "Chat" : "Profile"} · ${item.reported_nickname ?? "Deleted account"}`}
                  trail={age(item.created_at, now)}
                  onClick={() => onOpenReport(item.id)}
                />
              </li>
            ))}
          </ul>
        )}
        {items && items.length > 3 && (
          <button type="button" className="link" onClick={onOpenQueue}>
            See all {count} reports
          </button>
        )}
      </Section>

      {me.role === "admin" && (
        <Section title="Admin">
          <div className="tiles">
            {ADMIN_SECTIONS.map(({ section, label, detail, icon: Icon }) => (
              <Tile
                key={section}
                icon={<Icon size={18} />}
                label={label}
                detail={detail}
                onClick={() => onOpenSection(section)}
              />
            ))}
          </div>
        </Section>
      )}
    </section>
  );
}
