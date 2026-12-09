import { Eye, ShieldAlert, SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiError, getJson, type AuditActor, type AuditEntry, type AuditPage, type AuditPerson, type Failure } from "./api";
import { RULES, when } from "./labels";
import { Empty, Failed, Skeletons } from "./ui";

export interface AuditFilters {
  /** An account id, "cli" for the server CLI, or "" for anyone. */
  actor: string;
  action: string;
  /** A RealChat ID, as typed. */
  target: string;
  from_day: string;
  to_day: string;
  views: boolean;
}

export const DEFAULT_AUDIT_FILTERS: AuditFilters = {
  actor: "",
  action: "",
  target: "",
  from_day: "",
  to_day: "",
  views: false,
};

const ACTION_GROUPS: [string, [string, string][]][] = [
  [
    "Changes",
    [
      ["role_changed", "Role changed"],
      ["setting_changed", "Setting changed"],
      ["coins_adjusted", "Coins adjusted"],
      ["purchase_refunded", "Purchase refunded"],
      ["payment_recorded", "Payment recorded"],
    ],
  ],
  [
    "Moderation",
    [
      ["report_closed", "Report closed"],
      ["account_warned", "Warning"],
      ["account_suspended", "Suspension"],
      ["account_banned", "Ban"],
      ["restriction_lifted", "Restriction lifted"],
    ],
  ],
  [
    "Views",
    [
      ["report_viewed", "Report opened"],
      ["media_viewed", "Media viewed"],
      ["account_looked_up", "Account looked up"],
      ["account_viewed", "Account opened"],
      ["chats_listed", "Stored chats listed"],
      ["chat_opened", "Stored chat opened"],
      ["users_listed", "Users listed"],
      ["analytics_viewed", "Analytics opened"],
      ["audit_viewed", "Audit log opened"],
    ],
  ],
];
// Each action's kind, for its icon: a change, a moderation action, or a view.
const KIND_OF: Record<string, "change" | "danger" | "view"> = Object.fromEntries(
  ACTION_GROUPS.flatMap(([group, actions]) =>
    actions.map(([action]) => [action, group === "Moderation" ? "danger" : group === "Views" ? "view" : "change"]),
  ),
);
const KIND_ICONS = { change: SlidersHorizontal, danger: ShieldAlert, view: Eye };

const ACTION_LABELS: Record<string, string> = Object.fromEntries(ACTION_GROUPS.flatMap(([, actions]) => actions));

/** The query string for a page: only the filters that are set. */
export function auditQuery(filters: AuditFilters, before: number | null): string {
  const params = new URLSearchParams();
  if (filters.actor === "cli") params.set("cli", "true");
  else if (filters.actor) params.set("actor", filters.actor);
  for (const name of ["action", "target", "from_day", "to_day"] as const) {
    const value = filters[name].trim();
    if (value) params.set(name, value);
  }
  if (filters.views) params.set("views", "true");
  if (before !== null) params.set("before", String(before));
  return params.toString();
}

function person(found: AuditPerson): string {
  if (found.cli) return "Server CLI";
  if (found.deleted) return "Deleted account";
  // A live account without a nickname keeps its RealChat ID, so two can be told apart.
  const name = found.nickname ?? "Unnamed account";
  return found.public_id ? `${name} · ${found.public_id}` : name;
}

function rule(value: string | null): string {
  if (!value) return "";
  const [name, days] = value.split(" ");
  const text = RULES[name ?? ""] ?? value;
  return days ? `${text}, ${days.replace("d", " days")}` : text;
}

function setting(key: string | null): string {
  return key ? key.replaceAll("_", " ") : "a setting";
}

/** What an entry says happened, in words. */
export function describe(entry: AuditEntry): string {
  const target = entry.target ? person(entry.target) : "";
  const change = `${entry.old_value ?? "—"} → ${entry.new_value ?? "—"}`;
  switch (entry.action) {
    case "role_changed":
      return `changed the role of ${target}: ${change}`;
    case "setting_changed":
      return `changed ${setting(entry.setting_key)}: ${change}`;
    case "coins_adjusted":
      return `adjusted ${target}'s coins by ${entry.new_value ?? "?"}`;
    case "purchase_refunded":
      return `refunded payment ${entry.new_value ?? "?"} of ${target}`;
    case "payment_recorded":
      return `recorded payment ${entry.new_value ?? "?"} for ${target}`;
    case "report_closed":
      return `closed ${entry.new_value ?? "a report"} with no action`;
    case "account_warned":
      return `warned ${target} (${rule(entry.new_value)})`;
    case "account_suspended":
      return `suspended ${target} (${rule(entry.new_value)})`;
    case "account_banned":
      return `banned ${target} (${rule(entry.new_value)})`;
    case "restriction_lifted":
      return `lifted ${target}'s restriction (${change})`;
    default: {
      const what = (ACTION_LABELS[entry.action] ?? entry.action).toLowerCase();
      const details = [target, entry.new_value].filter(Boolean).join(" · ");
      return details ? `${what}: ${details}` : what;
    }
  }
}

interface Props {
  launchData: string;
  filters: AuditFilters;
  onFilters: (filters: AuditFilters) => void;
  onOpen: (accountId: number) => void;
  onFailure: (failure: Failure) => void;
}

/** Admins only: the audit log, newest first, read-only (D-072). Reading it is audited. */
export function AuditView({ launchData, filters, onFilters, onOpen, onFailure }: Props) {
  const [draft, setDraft] = useState<AuditFilters>(filters);
  const [actors, setActors] = useState<AuditActor[]>([]);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [older, setOlder] = useState<number | null>(null);
  // The entry older entries are loaded from; null for the newest page.
  const [before, setBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getJson<AuditActor[]>("/api/moderation/audit/actors", launchData)
      .then((loaded) => {
        if (active) setActors(loaded);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = error instanceof ApiError ? error.failure : "error";
        if (failure === "reopen" || failure === "denied") onFailure(failure);
        // Otherwise the filter just offers fewer choices.
      });
    return () => {
      active = false;
    };
  }, [launchData, onFailure]);

  useEffect(() => {
    let active = true;
    getJson<AuditPage>(`/api/moderation/audit?${auditQuery(filters, before)}`, launchData)
      .then((loaded) => {
        if (!active) return;
        setEntries((current) => (before === null ? loaded.entries : [...current, ...loaded.entries]));
        setOlder(loaded.older);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = error instanceof ApiError ? error.failure : "error";
        if (failure === "reopen" || failure === "denied") onFailure(failure);
        else setFailed(failure === "invalid" ? "Check the filter values." : "The audit log couldn't be loaded.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [launchData, filters, before, onFailure, attempt]);

  // How many filters the form has set (the views switch counts when on).
  const activeFilters = [draft.actor, draft.action, draft.target, draft.from_day, draft.to_day].filter(
    (value) => value.trim() !== "",
  ).length + (draft.views ? 1 : 0);

  function set<K extends keyof AuditFilters>(name: K, value: AuditFilters[K]) {
    setDraft((current) => ({ ...current, [name]: value }));
  }

  function apply(next: AuditFilters) {
    setLoading(true);
    setFailed(null);
    setBefore(null);
    setEntries([]);
    setOlder(null);
    onFilters({ ...next }); // a new object, so the same filters load again too
  }

  return (
    <section className="screen" aria-label="Audit log">
      <h2>Audit log</h2>
      <p className="hint">Every admin and moderation action, newest first. Opening this log is itself logged.</p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          apply(draft);
        }}
      >
        <details className="card filters">
          <summary>
            <span>Filters</span>
            {activeFilters > 0 && <span className="chip accent">{activeFilters} on</span>}
          </summary>
        <label>
          Who acted
          <select value={draft.actor} onChange={(event) => set("actor", event.target.value)}>
            <option value="">Anyone</option>
            {actors.map((actor) =>
              actor.cli ? (
                <option key="cli" value="cli">
                  Server CLI
                </option>
              ) : (
                <option key={actor.id} value={String(actor.id)}>
                  {person({ ...actor, findable: false })}
                </option>
              ),
            )}
          </select>
        </label>
        <label>
          Action
          <select value={draft.action} onChange={(event) => set("action", event.target.value)}>
            <option value="">Any</option>
            {ACTION_GROUPS.map(([group, actions]) => (
              <optgroup key={group} label={group}>
                {actions.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          Acted on (RealChat ID)
          <input value={draft.target} maxLength={64} onChange={(event) => set("target", event.target.value)} />
        </label>
        <label>
          From
          <input type="date" value={draft.from_day} onChange={(event) => set("from_day", event.target.value)} />
        </label>
        <label>
          To
          <input type="date" value={draft.to_day} onChange={(event) => set("to_day", event.target.value)} />
        </label>
        <label>
          <input type="checkbox" checked={draft.views} onChange={(event) => set("views", event.target.checked)} /> Show
          views too (opening reports, accounts, lists)
        </label>
        </details>
        <button type="submit" className="primary">
          Apply
        </button>
      </form>

      {failed && (
        <Failed
          message={failed}
          onRetry={() => {
            setFailed(null);
            setLoading(true);
            setAttempt((count) => count + 1);
          }}
        />
      )}
      {!loading && !failed && entries.length === 0 && <Empty title="No entries match.">Try other filters.</Empty>}
      <ul className="list" aria-label="Entries">
        {entries.map((entry) => {
          const kind = KIND_OF[entry.action] ?? "change";
          const Icon = KIND_ICONS[kind];
          const content = (
            <>
              <span className={`icon-box ${kind}`} aria-hidden="true">
                <Icon size={18} />
              </span>
              <span className="item-body">
                <span className="row-title">
                  {person(entry.actor)} {describe(entry)}
                </span>
                <span className="row-meta">
                  {when(entry.at)}
                  {entry.reason && ` · “${entry.reason}”`}
                </span>
              </span>
            </>
          );
          const opens = entry.target?.findable ? entry.target.id : null;
          return (
            <li key={entry.id}>
              {opens !== null ? (
                <button type="button" className="item" onClick={() => onOpen(opens)}>
                  {content}
                </button>
              ) : (
                <div className="item">{content}</div>
              )}
            </li>
          );
        })}
      </ul>
      {loading && <Skeletons count={entries.length ? 1 : 4} label="Loading entries" />}
      {!loading && !failed && older !== null && (
        <button
          type="button"
          className="link"
          onClick={() => {
            setLoading(true);
            setBefore(older);
          }}
        >
          Load older
        </button>
      )}
    </section>
  );
}
