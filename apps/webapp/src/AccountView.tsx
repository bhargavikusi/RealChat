import { useCallback, useEffect, useState } from "react";

import { ActionPanel } from "./ActionPanel";
import { AdminThreads } from "./AdminThreads";
import { ApiError, getJson, type Account, type AccountActionKind, type Failure, type ReportSummary } from "./api";
import { REASONS, when } from "./labels";
import { PersonCard, RecordSection } from "./people";
import { Failed, notice, Section, Skeletons, Toast, type Notice } from "./ui";

interface Props {
  launchData: string;
  accountId: number;
  isAdmin: boolean;
  onOpenReport: (reportId: number) => void;
  onFailure: (failure: Failure) => void;
}

function Reports({ title, reports, onOpen }: { title: string; reports: ReportSummary[]; onOpen: (id: number) => void }) {
  return (
    <Section title={title}>
      {reports.length === 0 ? (
        <p className="hint">None.</p>
      ) : (
        <ul className="list">
          {reports.map((report) => (
            <li key={report.id}>
              <button type="button" className="row" onClick={() => onOpen(report.id)}>
                <span className="row-title">
                  {report.status === "open" && <span className="chip accent">Open</span>}{" "}
                  {REASONS[report.reason] ?? report.reason}
                </span>
                <span className="row-meta">
                  {report.kind === "chat" ? "Chat" : "Profile"} · {report.status}
                  {report.outcome ? ` (${report.outcome === "action_taken" ? "action taken" : "no action"})` : ""} ·{" "}
                  {when(report.created_at)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** One account: its card, status, record, reports, actions, and, for admins, its
 * stored chats. */
export function AccountView({ launchData, accountId, isAdmin, onOpenReport, onFailure }: Props) {
  const [data, setData] = useState<Account | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<Notice | null>(null);
  const clearOutcome = useCallback(() => setOutcome(null), []);

  useEffect(() => {
    let active = true;
    getJson<Account>(`/api/moderation/accounts/${accountId}`, launchData)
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
  }, [launchData, accountId, onFailure, attempt]);

  if (failed) {
    return (
      <Failed
        message="This account couldn't be loaded."
        onRetry={() => {
          setFailed(false);
          setAttempt((count) => count + 1);
        }}
      />
    );
  }
  if (data === null) return <Skeletons count={4} label="Loading the account" />;

  // Moderators can lift a suspension; only admins can lift a ban.
  const liftable = data.person.status === "suspended" || (data.person.status === "banned" && isAdmin);
  const kinds: AccountActionKind[] = liftable ? ["warn", "suspend", "ban", "lift"] : ["warn", "suspend", "ban"];
  return (
    <article className="screen" aria-label={`Account ${data.id}`}>
      <PersonCard role="Account" person={data.person} />
      {data.suspended_until && <p className="hint">Suspended until {when(data.suspended_until)}</p>}
      <Toast notice={outcome} onClose={clearOutcome} />

      <RecordSection record={data.record} />

      <Reports title="Reports received" reports={data.reports_received} onOpen={onOpenReport} />
      <Reports title="Reports made" reports={data.reports_made} onOpen={onOpenReport} />

      <ActionPanel
        key={attempt}
        launchData={launchData}
        path={`/api/moderation/accounts/${data.id}/action`}
        kinds={kinds}
        closesReport={false}
        nickname={data.person.nickname ?? "this account"}
        onDone={(done) => {
          setOutcome(notice(done));
          setAttempt((count) => count + 1); // reload the status and record
        }}
        onFailure={onFailure}
      />

      {isAdmin && <AdminThreads launchData={launchData} accountId={data.id} onFailure={onFailure} />}
    </article>
  );
}
