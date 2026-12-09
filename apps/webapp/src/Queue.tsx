import { Flag } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiError, getJson, type Failure, type QueueItem } from "./api";
import { age, QUEUE_LIMIT } from "./HomeView";
import { REASONS, when } from "./labels";
import { Empty, Failed, Item, Skeletons } from "./ui";

interface Props {
  launchData: string;
  onOpen: (reportId: number) => void;
  /** Sign-in problems, which end the session: reopen from the bot, or no access. */
  onFailure: (failure: Failure) => void;
}

/** Open reports, urgent first, then oldest first. */
export function Queue({ launchData, onOpen, onFailure }: Props) {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Ages count up while the queue stays open, as on Home.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true; // a late answer after leaving the queue is ignored
    getJson<QueueItem[]>("/api/moderation/reports", launchData)
      .then((loaded) => {
        if (!active) return;
        setNow(Date.now());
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

  return (
    <section className="screen" aria-label="Open reports">
      <h2>
        Open reports
        {items && items.length > 0 && (
          <span className="hint"> · {items.length >= QUEUE_LIMIT ? `${QUEUE_LIMIT}+` : items.length}</span>
        )}
      </h2>
      {failed && (
        <Failed
          message="The reports couldn't be loaded."
          onRetry={() => {
            setFailed(false);
            setAttempt((count) => count + 1);
          }}
        />
      )}
      {items === null && !failed && <Skeletons count={4} label="Loading reports" />}
      {items?.length === 0 && <Empty title="No open reports.">New reports will show up here.</Empty>}
      <ul className="list">
        {items?.map((item) => (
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
              meta={`${item.kind === "chat" ? "Chat" : "Profile"} · ${item.reported_nickname ?? "Deleted account"} · ${when(item.created_at)}${item.has_details ? " · details" : ""}`}
              trail={age(item.created_at, now)}
              onClick={() => onOpen(item.id)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
