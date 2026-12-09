import { Flag, House, Menu, Search, ShieldCheck } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";

import { AccountView } from "./AccountView";
import { DEFAULT_ANALYTICS, type AnalyticsChoice } from "./analytics";
import { AuditView, DEFAULT_AUDIT_FILTERS, type AuditFilters } from "./AuditView";
import { ApiError, getJson, type Failure, type Me, type SettingItem } from "./api";
import { ADMIN_SECTIONS, HomeView } from "./HomeView";
import { Lookup } from "./Lookup";
import { Queue } from "./Queue";
import { SettingDetail, SettingsList } from "./SettingsView";
import { ReportView } from "./ReportView";
import { DEFAULT_FILTERS, UsersView, type UserFilters } from "./UsersView";
import { haptic, webApp } from "./telegram";
import { Item, notice, Toast, type Notice } from "./ui";

// Loaded only when an admin opens Analytics: the charts are most of the app's size.
const AnalyticsView = lazy(() => import("./AnalyticsView").then((module) => ({ default: module.AnalyticsView })));

type State = { kind: "loading" } | { kind: "signedIn"; me: Me } | { kind: Failure };
type Screen =
  | { name: "home" }
  | { name: "more" }
  | { name: "queue" }
  | { name: "report"; id: number; back: Screen }
  | { name: "lookup" }
  | { name: "account"; id: number; back: Screen }
  | { name: "users" }
  | { name: "analytics" }
  | { name: "settings" }
  | { name: "audit" }
  | { name: "setting"; setting: SettingItem; back: Screen };

type Tab = "home" | "reports" | "lookup" | "more";

/** The bottom-bar tab a screen belongs to: a report or account belongs to where it was
 * opened, and the admin sections to More. */
function tabOf(screen: Screen): Tab {
  if (screen.name === "report" || screen.name === "account" || screen.name === "setting") {
    return tabOf(screen.back);
  }
  if (screen.name === "home") return "home";
  if (screen.name === "lookup") return "lookup";
  if (screen.name === "queue") return "reports";
  return "more";
}

const TABS: { tab: Tab; label: string; icon: typeof House; screen: Screen; adminOnly?: boolean }[] = [
  { tab: "home", label: "Home", icon: House, screen: { name: "home" } },
  { tab: "reports", label: "Reports", icon: Flag, screen: { name: "queue" } },
  { tab: "lookup", label: "Lookup", icon: Search, screen: { name: "lookup" } },
  { tab: "more", label: "More", icon: Menu, screen: { name: "more" }, adminOnly: true },
];

const ROLE_LABELS: Record<Me["role"], string> = { moderator: "Moderator", admin: "Admin" };

const MESSAGES: Record<Failure, string> = {
  reopen: "Please open this again from 🛡 Moderation in RealChat's Advanced settings.",
  denied: "This panel is for RealChat moderators and admins.",
  conflict: "Something changed meanwhile. Please try again.",
  notFound: "That wasn't found.",
  invalid: "That request wasn't valid.",
  telegram: "Telegram couldn't be reached. Please try again.",
  error: "Something went wrong. Please try again.",
};

/** The first screen: the report in `?report=<id>` (an urgent-report alert's button),
 * else Home. */
function startScreen(): Screen {
  const id = Number(new URLSearchParams(window.location.search).get("report"));
  return Number.isInteger(id) && id > 0 ? { name: "report", id, back: { name: "queue" } } : { name: "home" };
}

/** Where Telegram's back button goes from a screen, if anywhere. */
function backFrom(screen: Screen): Screen | null {
  if (screen.name === "report") return screen.back;
  if (screen.name === "account") return screen.back;
  if (screen.name === "setting") return screen.back;
  return null;
}

export function App() {
  const launchData = webApp()?.initData ?? "";
  const [state, setState] = useState<State>(launchData ? { kind: "loading" } : { kind: "reopen" });
  const [screen, setScreen] = useState<Screen>(startScreen);
  // The outcome of an action, or a failure that left a screen: shown as a toast.
  const [toast, setNotice] = useState<Notice | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);
  // Kept here, so going back from an account to the directory keeps the search.
  const [userFilters, setUserFilters] = useState<UserFilters>(DEFAULT_FILTERS);
  // And going back from an account to the analytics keeps the dashboard and period.
  const [analytics, setAnalytics] = useState<AnalyticsChoice>(DEFAULT_ANALYTICS);
  // And going back from a setting keeps the settings search.
  const [settingsSearch, setSettingsSearch] = useState("");
  // And going back from an account opened in the audit log keeps its filters.
  const [auditFilters, setAuditFilters] = useState<AuditFilters>(DEFAULT_AUDIT_FILTERS);

  // Sign-in problems end the session; anything else returns to the reports with a
  // notice. Failures within a screen are shown there, with a way to try again.
  const fail = useCallback((failure: Failure) => {
    if (failure === "reopen" || failure === "denied") {
      setState({ kind: failure });
    } else {
      setScreen({ name: "queue" });
      setNotice(notice(MESSAGES[failure], "error"));
    }
  }, []);

  useEffect(() => {
    const app = webApp();
    app?.ready();
    app?.expand();
    if (!launchData) return;
    getJson<Me>("/api/moderation/me", launchData)
      .then((me) => setState({ kind: "signedIn", me }))
      .catch((error: unknown) => setState({ kind: error instanceof ApiError ? error.failure : "error" }));
  }, [launchData]);

  useEffect(() => {
    const back = webApp()?.BackButton;
    if (!back) return;
    const target = backFrom(screen);
    const go = () => {
      if (!target) return;
      haptic("select");
      setNotice(null); // an outcome belongs to the screen it was shown on
      setScreen(target);
    };
    if (target) {
      back.show();
      back.onClick(go);
    } else {
      back.hide();
    }
    return () => back.offClick(go);
  }, [screen]);

  const tab = tabOf(screen);

  /** Every move the user makes between screens: a light haptic tick, and no old notice. */
  function go(next: Screen) {
    haptic("select");
    setNotice(null);
    setScreen(next);
  }

  return (
    <main className="panel">
      <header className="header">
        <div>
          {/* Announced to screen readers when it changes; failures as alerts. */}
          <div role="status" aria-live="polite">
            {state.kind === "loading" && <p className="eyebrow">Signing in…</p>}
            {state.kind === "signedIn" && (
              <p className="eyebrow">
                {state.me.nickname ?? "You"} · {ROLE_LABELS[state.me.role]}
              </p>
            )}
          </div>
          <h1>Moderation</h1>
        </div>
        <ShieldCheck className="hint" size={28} aria-hidden="true" />
      </header>
      {state.kind !== "loading" && state.kind !== "signedIn" && (
        <p className="notice" role="alert">
          {MESSAGES[state.kind]}
        </p>
      )}
      {state.kind === "signedIn" && (
        <>
          <Toast notice={toast} onClose={clearNotice} />
          <nav className="bottom-bar" aria-label="Sections">
            {TABS.filter((item) => !item.adminOnly || state.me.role === "admin").map(({ tab: name, label, icon: Icon, screen: target }) => (
              <button
                key={name}
                type="button"
                aria-current={tab === name ? "page" : undefined}
                onClick={() => go(target)}
              >
                <Icon size={22} aria-hidden="true" />
                {label}
              </button>
            ))}
          </nav>
          {screen.name === "home" && (
            <HomeView
              launchData={launchData}
              me={state.me}
              onOpenReport={(id) => go({ name: "report", id, back: { name: "home" } })}
              onOpenQueue={() => go({ name: "queue" })}
              onOpenSection={(section) => go({ name: section })}
              onFailure={fail}
            />
          )}
          {screen.name === "more" && state.me.role === "admin" && (
            <section className="screen" aria-label="More">
              <h2>Admin</h2>
              <ul className="list">
                {ADMIN_SECTIONS.map(({ section, label, detail, icon: Icon }) => (
                  <li key={section}>
                    <Item icon={<Icon size={20} />} title={label} meta={detail} onClick={() => go({ name: section })} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {screen.name === "queue" && (
            <Queue
              launchData={launchData}
              onOpen={(id) => {
                go({ name: "report", id, back: { name: "queue" } });
              }}
              onFailure={fail}
            />
          )}
          {screen.name === "report" && (
            <ReportView
              launchData={launchData}
              reportId={screen.id}
              onDone={(done) => {
                setNotice(notice(done));
                // The queue, where the outcome is shown, unless it came from an account.
                setScreen(screen.back.name === "account" ? screen.back : { name: "queue" });
              }}
              onFailure={fail}
            />
          )}
          {screen.name === "lookup" && (
            <Lookup
              launchData={launchData}
              onOpen={(id) => {
                go({ name: "account", id, back: { name: "lookup" } });
              }}
              onFailure={fail}
            />
          )}
          {screen.name === "analytics" && state.me.role === "admin" && (
            <Suspense fallback={<p className="hint">Loading…</p>}>
              <AnalyticsView
                launchData={launchData}
                choice={analytics}
                onChoice={setAnalytics}
                onOpenAccount={(id) => {
                  go({ name: "account", id, back: { name: "analytics" } });
                }}
                onFailure={fail}
              />
            </Suspense>
          )}
          {screen.name === "audit" && state.me.role === "admin" && (
            <AuditView
              launchData={launchData}
              filters={auditFilters}
              onFilters={setAuditFilters}
              onOpen={(id) => {
                go({ name: "account", id, back: { name: "audit" } });
              }}
              onFailure={fail}
            />
          )}
          {screen.name === "settings" && state.me.role === "admin" && (
            <SettingsList
              launchData={launchData}
              search={settingsSearch}
              onSearch={setSettingsSearch}
              onOpen={(setting) => go({ name: "setting", setting, back: { name: "settings" } })}
              onFailure={fail}
            />
          )}
          {screen.name === "setting" && state.me.role === "admin" && (
            <SettingDetail
              key={screen.setting.key}
              launchData={launchData}
              setting={screen.setting}
              onSaved={(setting) =>
                // Only while that setting is still open: a late reply never brings it back.
                setScreen((open) =>
                  open.name === "setting" && open.setting.key === setting.key ? { ...open, setting } : open,
                )
              }
              onFailure={fail}
            />
          )}
          {screen.name === "users" && state.me.role === "admin" && (
            <UsersView
              launchData={launchData}
              filters={userFilters}
              onFilters={setUserFilters}
              onOpen={(id) => {
                go({ name: "account", id, back: { name: "users" } });
              }}
              onFailure={fail}
            />
          )}
          {screen.name === "account" && (
            <AccountView
              key={screen.id}
              launchData={launchData}
              accountId={screen.id}
              isAdmin={state.me.role === "admin"}
              onOpenReport={(id) => {
                go({ name: "report", id, back: screen });
              }}
              onFailure={fail}
            />
          )}
        </>
      )}
    </main>
  );
}
