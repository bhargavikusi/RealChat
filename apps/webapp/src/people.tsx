// People and their record, as the report review and the account view show them (#115).

import type { Person, Review } from "./api";
import { ACTIONS, RULES, when } from "./labels";
import { Avatar, Section } from "./ui";

const STATUS_TONE: Record<string, string> = {
  active: "chip ok",
  suspended: "chip warn",
  banned: "chip danger",
};

/** A status as a chip: green while active, amber while suspended, red when banned. */
export function StatusChip({ status }: { status: string }) {
  return <span className={STATUS_TONE[status] ?? "chip"}>{status[0]?.toUpperCase() + status.slice(1)}</span>;
}

/** Someone in a report, or the account looked up: who they are and their status. */
export function PersonCard({ role, person }: { role: string; person: Person }) {
  if (person.deleted) {
    return (
      <section className="card person" aria-label={role}>
        <div className="person-head">
          <Avatar name={null} />
          <span className="person-name">
            <span className="eyebrow">{role}</span>
            <strong>Deleted account</strong>
          </span>
          <StatusChip status={person.status} />
        </div>
      </section>
    );
  }
  const details = [person.age, person.gender, person.country_code, person.city].filter(Boolean).join(" · ");
  return (
    <section className="card person" aria-label={role}>
      <div className="person-head">
        <Avatar name={person.nickname} />
        <span className="person-name">
          <span className="eyebrow">{role}</span>
          <strong>{person.nickname}</strong>
          <span className="row-meta">
            {person.public_id && `ID ${person.public_id}`}
            {person.public_id && details && " · "}
            {details}
          </span>
        </span>
        <StatusChip status={person.status} />
      </div>
      {person.bio && <p className="quote">{person.bio}</p>}
    </section>
  );
}

/** Past warnings, suspensions, and bans, and reports received: figures, then history. */
export function RecordSection({ record }: { record: Review["record"] }) {
  const count = (kind: string) => record.actions.filter((action) => action.kind === kind).length;
  return (
    <Section title="Record">
      <ul className="stats" aria-label="Figures">
        <li className="stat">
          <strong>{count("warn")}</strong>
          <span>Warnings</span>
        </li>
        <li className="stat">
          <strong>{count("suspend") + count("ban")}</strong>
          <span>Suspensions and bans</span>
        </li>
        <li className="stat">
          <strong>{record.reports_received}</strong>
          <span>Reports received ({record.reports_open} open)</span>
        </li>
      </ul>
      {record.actions.length === 0 ? (
        <p className="hint">No past warnings, suspensions, or bans.</p>
      ) : (
        <ul className="list history">
          {record.actions.map((action, index) => (
            <li key={index} className="row">
              <span className="row-title">
                {ACTIONS[action.kind] ?? action.kind}
                {action.days ? ` (${action.days} days${action.ends_at ? `, until ${when(action.ends_at)}` : ""})` : ""}
              </span>
              <span className="row-meta">
                {action.rule ? `${RULES[action.rule] ?? action.rule} · ` : ""}
                {when(action.created_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
