import { Search } from "lucide-react";
import { useEffect, useState } from "react";

import { ApiError, getJson, postJson, type Failure, type SettingChange, type SettingItem } from "./api";
import { when } from "./labels";
import { confirmAction } from "./telegram";
import { Empty, Failed, Section, Skeletons } from "./ui";

function shown(setting: SettingItem, value: number): string {
  if (setting.switch) return value ? "On" : "Off";
  return `${value.toLocaleString()} ${setting.unit}`;
}

/** A value as the audit log stored it: text, shown the same way as a live value. */
function logged(setting: SettingItem, value: string | null): string {
  if (value === null) return "—";
  return /^\d+$/.test(value) ? shown(setting, Number(value)) : value;
}

function failureOf(error: unknown): Failure {
  return error instanceof ApiError ? error.failure : "error";
}

interface ListProps {
  launchData: string;
  search: string;
  onSearch: (search: string) => void;
  onOpen: (setting: SettingItem) => void;
  onFailure: (failure: Failure) => void;
}

/** Admins only: every runtime setting, grouped, with a search (D-072). */
export function SettingsList({ launchData, search, onSearch, onOpen, onFailure }: ListProps) {
  const [settings, setSettings] = useState<SettingItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getJson<SettingItem[]>("/api/moderation/settings", launchData)
      .then((loaded) => {
        if (active) setSettings(loaded);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = failureOf(error);
        if (failure === "reopen" || failure === "denied") onFailure(failure);
        else setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [launchData, onFailure, attempt]);

  const words = search.trim().toLowerCase();
  const matching = (settings ?? []).filter(
    (setting) => !words || `${setting.label} ${setting.note} ${setting.group}`.toLowerCase().includes(words),
  );
  const groups = [...new Set(matching.map((setting) => setting.group))];
  return (
    <section aria-label="Settings">
      <h2>Settings</h2>
      <p className="hint">Changes apply within 10 seconds, in the bot too, and are logged.</p>
      <label htmlFor="settings-search" className="eyebrow">
        Search settings
      </label>
      <div className="search">
        <Search size={18} aria-hidden="true" />
        <input id="settings-search" type="search" value={search} onChange={(event) => onSearch(event.target.value)} />
      </div>
      {failed && (
        <Failed
          message="The settings couldn't be loaded."
          onRetry={() => {
            setFailed(false);
            setAttempt((count) => count + 1);
          }}
        />
      )}
      {!settings && !failed && <Skeletons count={4} label="Loading settings" />}
      {settings && groups.length === 0 && <Empty title={`No setting matches “${search.trim()}”.`} />}
      {groups.map((group) => (
        <Section key={group} title={group} level={3}>
          <ul className="list card group">
            {matching
              .filter((setting) => setting.group === group)
              .map((setting) => (
                <li key={setting.key}>
                  <button type="button" className="setting" onClick={() => onOpen(setting)}>
                    <span className="item-body">
                      <span className="row-title">{setting.label}</span>
                      <span className="row-meta">
                        {[
                          !setting.switch &&
                            `${setting.minimum.toLocaleString()}–${setting.maximum.toLocaleString()}`,
                          setting.note,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    <span className="setting-value">
                      {setting.value === setting.default && <span className="chip">Default</span>}{" "}
                      {shown(setting, setting.value)}
                    </span>
                  </button>
                </li>
              ))}
          </ul>
        </Section>
      ))}
    </section>
  );
}

interface DetailProps {
  launchData: string;
  setting: SettingItem;
  onSaved: (setting: SettingItem) => void;
  onFailure: (failure: Failure) => void;
}

/** One setting: change it, with Telegram's confirmation, and see its history. */
export function SettingDetail({ launchData, setting, onSaved, onFailure }: DetailProps) {
  const [current, setCurrent] = useState(setting);
  const [draft, setDraft] = useState(String(setting.value));
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<{ text: string; alert: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<SettingChange[] | null>(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyLoad, setHistoryLoad] = useState(0);

  useEffect(() => {
    let active = true;
    getJson<SettingChange[]>(`/api/moderation/settings/${setting.key}/history`, launchData)
      .then((loaded) => {
        if (active) setHistory(loaded);
      })
      .catch((error: unknown) => {
        if (!active) return;
        const failure = failureOf(error);
        if (failure === "reopen" || failure === "denied") onFailure(failure);
        else setHistoryFailed(true);
      });
    return () => {
      active = false;
    };
  }, [launchData, setting.key, onFailure, historyLoad]);

  const value = /^\d{1,9}$/.test(draft.trim()) ? Number(draft.trim()) : null;
  const inRange = value !== null && value >= current.minimum && value <= current.maximum;

  async function save() {
    if (value === null || !inRange) return;
    if (value === current.value) {
      setMessage({ text: "That's already the current value.", alert: false });
      return;
    }
    const confirmed = await confirmAction(
      `Change “${current.label}” from ${shown(current, current.value)} to ${shown(current, value)}?`,
    );
    if (!confirmed) return;
    setBusy(true);
    setMessage(null);
    try {
      await postJson(`/api/moderation/settings/${current.key}`, launchData, {
        value,
        expected: current.value,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      const saved = { ...current, value };
      setCurrent(saved);
      setReason("");
      setMessage({ text: "Saved.", alert: false });
      onSaved(saved);
      setHistory(null);
      setHistoryFailed(false);
      setHistoryLoad((count) => count + 1);
    } catch (error: unknown) {
      const failure = failureOf(error);
      if (failure === "reopen" || failure === "denied") onFailure(failure);
      else if (failure === "conflict") {
        setMessage({ text: "Someone changed this setting meanwhile. Go back and open it again.", alert: true });
      } else if (failure === "invalid") {
        setMessage({ text: "That value isn't allowed.", alert: true });
      } else setMessage({ text: "The change couldn't be saved. Please try again.", alert: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="screen" aria-label={current.label}>
      <div className="title-block">
        <p className="eyebrow">{current.group}</p>
        <h2>{current.label}</h2>
      </div>
      <div className="card value-card" role="group" aria-label="Current value">
        <span className="eyebrow">Now</span>
        <strong>{shown(current, current.value)}</strong>
        <span className="row-meta">
          Default {shown(current, current.default)}
          {!current.switch &&
            ` · from ${current.minimum.toLocaleString()} to ${current.maximum.toLocaleString()}`}
          {current.note && ` · ${current.note}`}
        </span>
      </div>
      {message && (
        <p className="notice" role={message.alert ? "alert" : "status"}>
          {message.text}
        </p>
      )}
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {current.switch ? (
          <fieldset className="segmented">
            <legend>New value</legend>
            {[
              ["1", "On"],
              ["0", "Off"],
            ].map(([option, text]) => (
              <label key={option}>
                <input
                  type="radio"
                  name="value"
                  value={option}
                  checked={draft === option}
                  onChange={() => setDraft(option ?? "0")}
                />
                {text}
              </label>
            ))}
          </fieldset>
        ) : (
          <label>
            New value ({current.unit}, {current.minimum.toLocaleString()} to {current.maximum.toLocaleString()})
            <input
              inputMode="numeric"
              value={draft}
              aria-invalid={!inRange}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
        )}
        {!inRange && (
          <p className="hint" role="alert">
            Enter a whole number from {current.minimum.toLocaleString()} to {current.maximum.toLocaleString()}.
          </p>
        )}
        <label>
          Reason (optional, saved in the log)
          <input value={reason} maxLength={300} onChange={(event) => setReason(event.target.value)} />
        </label>
        <span className="confirm-spacer" aria-hidden="true" />
        <button type="submit" className="confirm" disabled={busy || !inRange}>
          Save
        </button>
      </form>

      <Section title="History">
        {historyFailed && (
          <Failed
            message="The history couldn't be loaded."
            onRetry={() => {
              setHistoryFailed(false);
              setHistoryLoad((count) => count + 1);
            }}
          />
        )}
        {!history && !historyFailed && <Skeletons count={2} label="Loading the history" />}
        {history && history.length === 0 && <Empty title="Never changed">It has its default value.</Empty>}
        {history && history.length > 0 && (
          <ul className="list">
            {history.map((change, index) => (
              <li key={`${change.at}-${index}`} className="row">
                <span className="row-title">
                  {logged(current, change.old_value)} → {logged(current, change.new_value)}
                </span>
                <span className="row-meta">
                  {when(change.at)} · {change.deleted ? "Deleted account" : (change.nickname ?? "Unnamed admin")}
                  {change.reason && ` · “${change.reason}”`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </section>
  );
}
