import { Image } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { ActionPanel } from "./ActionPanel";
import {
  ApiError,
  getJson,
  postJson,
  type Failure,
  type Item,
  type MediaBody,
  type ReportActionKind,
  type Review,
} from "./api";
import { KINDS, REASONS, when } from "./labels";
import { PersonCard, RecordSection } from "./people";
import { Empty, Failed, Section, Skeletons, Toast } from "./ui";

interface Props {
  launchData: string;
  reportId: number;
  onDone: (notice: string) => void;
  onFailure: (failure: Failure) => void;
}

const SENDERS: Record<Item["sender"], string> = {
  reporter: "Reporter",
  reported: "Reported",
  account: "Account",
  partner: "Partner",
};

export function Message({ item, disabled, onView }: { item: Item; disabled: boolean; onView: (item: Item) => void }) {
  const markers = [item.private && "Private mode", item.view_once && "View once", item.edited_at && "Edited"].filter(
    (marker): marker is string => Boolean(marker),
  );
  const kind = KINDS[item.kind] ?? item.kind;
  return (
    <li className={`message ${item.sender}`}>
      <span className="kind">{SENDERS[item.sender]}</span>
      {markers.length > 0 && (
        <span className="chips" aria-label="Markers">
          {markers.map((marker) => (
            <span key={marker} className="chip">
              {marker}
            </span>
          ))}
        </span>
      )}
      {item.kind !== "text" && !item.viewable && <span className="row-meta">{kind}</span>}
      {item.viewable && (
        <button type="button" className="media" disabled={disabled} onClick={() => onView(item)}>
          <Image size={22} aria-hidden="true" />
          {kind} · View in Telegram
        </button>
      )}
      {item.text && <span className="text">{item.text}</span>}
      {item.edited_text && <span className="text edited">Edited to: {item.edited_text}</span>}
      <span className="row-meta">{when(item.sent_at)}</span>
    </li>
  );
}

/** One report, with the people, the reported person's record, the content, and the
 * decision. */
export function ReportView({ launchData, reportId, onDone, onFailure }: Props) {
  const [data, setData] = useState<Review | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const [mediaNotice, setMediaNotice] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const clearMediaNotice = useCallback(() => setMediaNotice(null), []);
  // Answers that arrive after leaving this report are ignored.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    getJson<Review>(`/api/moderation/reports/${reportId}`, launchData)
      .then((loaded) => {
        if (active) setData(loaded);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = error instanceof ApiError ? error.failure : "error";
        if (failure === "reopen" || failure === "denied" || failure === "notFound") onFailure(failure);
        else setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [launchData, reportId, onFailure, attempt]);

  async function view(body: MediaBody) {
    if (sending) return;
    setSending(true);
    setMediaNotice(null);
    try {
      await postJson(`/api/moderation/reports/${reportId}/media`, launchData, body);
      if (mounted.current) {
        setMediaNotice({ text: "Sent to your Telegram chat. It's queued for deletion after 10 minutes.", tone: "ok" });
      }
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && (error.failure === "reopen" || error.failure === "denied")) {
        onFailure(error.failure);
      } else if (error instanceof ApiError && error.failure === "telegram") {
        setMediaNotice({ text: "Telegram couldn't send it. Please try again.", tone: "error" });
      } else {
        setMediaNotice({ text: "That item is no longer available.", tone: "error" });
      }
    } finally {
      if (mounted.current) setSending(false);
    }
  }

  if (failed) {
    return (
      <Failed
        message="This report couldn't be loaded."
        onRetry={() => {
          setFailed(false);
          setAttempt((count) => count + 1);
        }}
      />
    );
  }
  if (data === null) return <Skeletons count={4} label="Loading the report" />;
  const open = data.status === "open";
  return (
    <article className="screen" aria-label={`Report ${data.id}`}>
      <div className="title-block">
        <p className="eyebrow">
          Report #{data.id} · {data.kind === "chat" ? "Chat report" : "Profile report"} · {when(data.created_at)}
        </p>
        <h2>{REASONS[data.reason] ?? data.reason}</h2>
        <div className="chips">
          {data.urgent && <span className="chip danger">Urgent</span>}
          {!open && (
            <span className="chip">Closed · {data.outcome === "action_taken" ? "action taken" : "no action"}</span>
          )}
        </div>
      </div>
      {data.details && <p className="details-card quote">“{data.details}”</p>}

      <div className="cards">
        <PersonCard role="Reported" person={data.reported} />
        <PersonCard role="Reporter" person={data.reporter} />
      </div>
      {data.reported.has_photo && (
        <button type="button" className="link" disabled={sending} onClick={() => void view({ source: "photo" })}>
          View their profile photo in Telegram
        </button>
      )}

      <RecordSection record={data.record} />

      <Section title={data.kind === "chat" ? "Chat" : "Direct messages"}>
        {data.messages.length === 0 ? (
          <Empty title="No stored messages" />
        ) : (
          <ul className="messages" aria-label={data.kind === "chat" ? "Chat" : "Direct contact"}>
            {data.messages.map((item) => (
              <Message
                key={`${item.source}-${item.id}`}
                item={item}
                disabled={sending}
                onView={(chosen) => void view({ source: chosen.source, item_id: chosen.id })}
              />
            ))}
          </ul>
        )}
      </Section>
      {data.requests.length > 0 && (
        <Section title="Chat requests">
          <ul className="list">
            {data.requests.map((request, index) => (
              <li key={index} className="row">
                <span className="row-title">{request.sender === "reporter" ? "From the reporter" : "From the reported"}</span>
                <span className="row-meta">
                  {request.status} · {when(request.created_at)}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Toast message={mediaNotice?.text ?? null} tone={mediaNotice?.tone} onClose={clearMediaNotice} />

      {open && (
        <ActionPanel
          launchData={launchData}
          path={`/api/moderation/reports/${data.id}/action`}
          kinds={["close", "warn", "suspend", "ban"] satisfies ReportActionKind[]}
          closesReport
          nickname={data.reported.nickname ?? "this account"}
          onDone={onDone}
          onFailure={onFailure}
        />
      )}
    </article>
  );
}
