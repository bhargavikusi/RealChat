import { useEffect, useState } from "react";

import { ApiError, getJson, postJson, type Failure, type SettingChange, type SettingItem } from "./api";
import { when } from "./labels";
import { confirmAction } from "./telegram";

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
      <label className="form">
        Search settings
        <input type="search" value={search} onChange={(event) => onSearch(event.target.value)} />
      </label>
      {failed && (
        <div className="notice" role="alert">
          <p>The settings couldn't be loaded.</p>
          <button
            type="button"
            className="link"
            onClick={() => {
              setFailed(false);
              setAttempt((count) => count + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}
      {!settings && !failed && <p className="hint">Loading…</p>}
      {settings && groups.length === 0 && <p className="hint">No setting matches “{search.trim()}”.</p>}
      {groups.map((group) => (
        <section key={group} className="chart" aria-label={group}>
          <h3>{group}</h3>
          <ul className="list">
            {matching
              .filter((setting) => setting.group === group)
              .map((setting) => (
                <li key={setting.key}>
                  <button type="button" className="row" onClick={() => onOpen(setting)}>
                    <span className="row-title">{setting.label}</span>
                    <span className="row-meta">
                      {setting.value === setting.default && <span className="badge">Default</span>}
                      {shown(setting, setting.value)}
                      {!setting.switch && ` · ${setting.minimum.toLocaleString()}–${setting.maximum.toLocaleString()}`}
                      {setting.note && ` · ${setting.note}`}
                    </span>
                  </button>
                </li>
              ))}
          </ul>
        </section>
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
    <section aria-label={current.label}>
      <h2>{current.label}</h2>
      <p className="hint">
        {current.group} · Now {shown(current, current.value)} · Default {shown(current, current.default)}
        {current.note && ` · ${current.note}`}
      </p>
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
          <fieldset>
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
        <button type="submit" className="primary" disabled={busy || !inRange}>
          Save
        </button>
      </form>

      <section className="chart" aria-label="History">
        <h3>History</h3>
        {historyFailed && (
          <div className="notice" role="alert">
            <p>The history couldn't be loaded.</p>
            <button
              type="button"
              className="link"
              onClick={() => {
                setHistoryFailed(false);
                setHistoryLoad((count) => count + 1);
              }}
            >
              Try again
            </button>
          </div>
        )}
        {!history && !historyFailed && <p className="hint">Loading…</p>}
        {history && history.length === 0 && <p className="hint">Never changed: it has its default value.</p>}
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
      </section>
    </section>
  );
}
