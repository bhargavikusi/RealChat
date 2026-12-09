import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { COLORS, duration } from "./charts";
import { TOAST_MS } from "./ui";
import { age, QUEUE_LIMIT } from "./HomeView";
import { followTheme } from "./telegram";
import { when } from "./labels";
import type { QueueItem, Review } from "./api";

const LAUNCH_DATA = "query_id=x&user=%7B%22id%22%3A1%7D&auth_date=1&hash=abc";

const QUEUE: QueueItem[] = [
  {
    id: 7,
    reason: "under_18",
    urgent: true,
    kind: "chat",
    created_at: "2026-11-21T12:00:00Z",
    has_details: true,
    reported_nickname: "Moon Child",
  },
];

const SPAM_REPORT: QueueItem = {
  id: 8,
  reason: "spam",
  urgent: false,
  kind: "profile",
  created_at: "2026-11-21T13:00:00Z",
  has_details: false,
  reported_nickname: "Sun Ray",
};

const person = (nickname: string) => ({
  public_id: "ABC123",
  nickname,
  age: 25,
  gender: "female",
  country_code: "IN",
  city: null,
  bio: null,
  has_photo: true,
  status: "active",
  deleted: false,
});

const REVIEW: Review = {
  id: 7,
  kind: "chat",
  reason: "under_18",
  urgent: true,
  details: "Says she is 15",
  status: "open",
  outcome: null,
  created_at: "2026-11-21T12:00:00Z",
  reporter: person("Night Owl"),
  reported: person("Moon Child"),
  record: {
    actions: [
      { kind: "suspend", rule: "threats", days: 3, ends_at: "2026-11-23T12:00:00Z", created_at: "2026-11-20T12:00:00Z" },
      { kind: "warn", rule: "spam", days: null, ends_at: null, created_at: "2026-11-18T12:00:00Z" },
    ],
    reports_received: 2,
    reports_open: 1,
  },
  messages: [
    {
      source: "chat",
      id: 1,
      sender: "reported",
      kind: "photo",
      text: "look",
      edited_text: null,
      edited_at: null,
      private: true,
      view_once: true,
      viewable: true,
      sent_at: "2026-11-21T11:00:00Z",
    },
    {
      source: "chat",
      id: 2,
      sender: "reporter",
      kind: "dice",
      text: null,
      edited_text: null,
      edited_at: null,
      private: false,
      view_once: false,
      viewable: false,
      sent_at: "2026-11-21T11:01:00Z",
    },
  ],
  requests: [],
};

type Handler = (path: string, init: RequestInit) => { status: number; body: unknown };

let calls: { path: string; init: RequestInit }[];
let confirmAnswer: boolean;

function serve(handler: Handler) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init: RequestInit) => {
      // Every request, reads and writes alike, is signed and carries no cookies.
      expect(new Headers(init.headers).get("Authorization")).toBe(`tma ${LAUNCH_DATA}`);
      expect(init.credentials).toBe("omit");
      calls.push({ path, init });
      const { status, body } = handler(path, init);
      return new Response(JSON.stringify(body), { status });
    }),
  );
}

function defaultHandler(path: string, init: RequestInit): { status: number; body: unknown } {
  if (path === "/api/moderation/me") return { status: 200, body: { role: "moderator", nickname: "Mod Max" } };
  if (path === "/api/moderation/reports") return { status: 200, body: QUEUE };
  if (path === "/api/moderation/reports/7" && !init.method?.startsWith("P")) return { status: 200, body: REVIEW };
  if (path.endsWith("/media")) return { status: 200, body: { deleted_after_seconds: 600 } };
  if (path.endsWith("/action")) return { status: 200, body: { result: "applied" } };
  return { status: 404, body: { error: "not_found" } };
}

beforeEach(() => {
  calls = [];
  confirmAnswer = true;
  window.Telegram = {
    WebApp: {
      initData: LAUNCH_DATA,
      colorScheme: "light",
      ready: vi.fn(),
      expand: vi.fn(),
      showConfirm: vi.fn((_message: string, callback: (ok: boolean) => void) => callback(confirmAnswer)),
      BackButton: { show: vi.fn(), hide: vi.fn(), onClick: vi.fn(), offClick: vi.fn() },
      HapticFeedback: { impactOccurred: vi.fn(), notificationOccurred: vi.fn(), selectionChanged: vi.fn() },
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.Telegram;
});

async function openReport() {
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
  await screen.findByRole("article", { name: "Report 7" });
  return user;
}

function bodyOf(call: { init: RequestInit } | undefined): unknown {
  const body = call?.init.body;
  return typeof body === "string" ? JSON.parse(body) : undefined;
}

function lastBody(): unknown {
  return bodyOf(calls.at(-1));
}

function actionCall() {
  return calls.find((call) => call.path.endsWith("/action"));
}

/** The form's submit button, after the action buttons with the same name. */
function submitButton(name: string): HTMLElement {
  const buttons = screen.getAllByRole("button", { name });
  const last = buttons[buttons.length - 1];
  if (last === undefined) throw new Error(`no ${name} button`);
  return last;
}

describe("signing in", () => {
  it("sends Telegram's launch data with every request, writes included", async () => {
    serve(defaultHandler);
    render(<App />);
    expect(await screen.findByText(/Mod Max · Moderator/)).toBeTruthy();
    // The shared fetch mock checks the header on each call; make writes too.
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
    await screen.findByRole("article", { name: "Report 7" });
    await user.click(screen.getByRole("button", { name: /profile photo/ }));
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    await screen.findByText("Report closed with no action.");
    expect(calls.map((call) => call.path)).toEqual([
      "/api/moderation/me",
      "/api/moderation/reports",
      "/api/moderation/reports/7",
      "/api/moderation/reports/7/media",
      "/api/moderation/reports/7/action",
      "/api/moderation/reports",
    ]);
  });

  it("asks to reopen from the bot without launch data", async () => {
    serve(defaultHandler);
    window.Telegram = undefined;
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/open this again from 🛡 Moderation/);
    expect(calls).toEqual([]);
  });

  it("explains a refusal", async () => {
    serve(() => ({ status: 403, body: { error: "forbidden" } }));
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/for RealChat moderators and admins/);
  });
});

describe("the queue", () => {
  it("lists open reports and says when there are none", async () => {
    serve(defaultHandler);
    render(<App />);
    const row = await screen.findByRole("button", { name: /Appears under 18/ });
    expect(row.textContent).toMatch(/Urgent/);
    expect(row.textContent).toMatch(/Moon Child/);
    cleanup();
    serve((path) =>
      path === "/api/moderation/reports"
        ? { status: 200, body: [] }
        : { status: 200, body: { role: "admin", nickname: null } },
    );
    const user = userEvent.setup();
    render(<App />);
    // Home says so, and so does the queue.
    expect(await screen.findByText("All clear")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reports" }));
    expect(await screen.findByText("No open reports.")).toBeTruthy();
  });
});

describe("a report", () => {
  it("shows the people, the record, and the chat", async () => {
    serve(defaultHandler);
    await openReport();
    expect(screen.getByText("“Says she is 15”")).toBeTruthy();
    const record = screen.getByRole("region", { name: "Record" });
    expect(within(within(record).getByRole("list", { name: "Figures" }))
        .getAllByRole("listitem")
        .map((stat) => stat.textContent)).toEqual([
      "1Warnings",
      "1Suspensions and bans",
      "2Reports received (1 open)",
    ]);
    expect(within(record).getByText(/^Spam, scams, or advertising ·/)).toBeTruthy();
    // A suspension shows when it ends.
    expect(screen.getByText(/Suspension \(3 days, until .*2026/)).toBeTruthy();
    const chat = screen.getByRole("region", { name: "Chat" });
    expect(within(chat).getByLabelText("Markers").textContent).toBe("Private modeView once");
    expect(within(chat).getByText("Dice")).toBeTruthy();
    // Only the photo can be sent; the dice has no file.
    expect(within(chat).getAllByRole("button", { name: /View in Telegram/ })).toHaveLength(1);
    expect(window.Telegram?.WebApp?.BackButton?.show).toHaveBeenCalled();
  });

  it("sends media to the moderator's chat", async () => {
    serve(defaultHandler);
    const user = await openReport();
    const chat = screen.getByRole("region", { name: "Chat" });
    await user.click(within(chat).getByRole("button", { name: /View in Telegram/ }));
    expect(await screen.findByText(/queued for deletion after 10 minutes/)).toBeTruthy();
    expect(calls.at(-1)?.path).toBe("/api/moderation/reports/7/media");
    expect(lastBody()).toEqual({ source: "chat", item_id: 1 });
    await user.click(screen.getByRole("button", { name: /profile photo/ }));
    await waitFor(() => expect(lastBody()).toEqual({ source: "photo" }));
  });
});

describe("actions", () => {
  it("asks for a rule, confirms, then sends the action", async () => {
    serve(defaultHandler);
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Suspend" }));
    await user.click(submitButton("Suspend"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Choose the rule/);
    expect(calls.some((call) => call.path.endsWith("/action"))).toBe(false);

    await user.selectOptions(screen.getByLabelText(/Rule broken/), "harassment");
    await user.selectOptions(screen.getByLabelText(/Days/), "7");
    await user.click(submitButton("Suspend"));

    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalledWith(
      "Suspend Moon Child for 7 days for: Harassment, hate, or bullying?",
      expect.any(Function),
    );
    expect(await screen.findByText("Account suspended. The report is closed.")).toBeTruthy();
    expect(actionCall()?.path).toBe("/api/moderation/reports/7/action");
    expect(bodyOf(actionCall())).toEqual({ kind: "suspend", rule: "harassment", days: 7 });
    // Back on the queue, reloaded.
    expect(calls.at(-1)?.path).toBe("/api/moderation/reports");
  });

  it("sends nothing when the confirmation is declined", async () => {
    serve(defaultHandler);
    confirmAnswer = false;
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalled();
    expect(calls.some((call) => call.path.endsWith("/action"))).toBe(false);
  });

  it("warns before a ban that only an admin can lift it", async () => {
    serve(defaultHandler);
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Ban" }));
    await user.selectOptions(screen.getByLabelText(/Rule broken/), "under_18");
    await user.click(submitButton("Ban"));
    await waitFor(() => expect(bodyOf(actionCall())).toEqual({ kind: "ban", rule: "under_18" }));
    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalledWith(
      expect.stringMatching(/Only an admin can lift a ban/),
      expect.any(Function),
    );
  });

  it("says when someone else already handled the report", async () => {
    serve((path, init) =>
      path.endsWith("/action")
        ? { status: 409, body: { error: "report_closed" } }
        : defaultHandler(path, init),
    );
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Someone already handled this report.");
  });
});

describe("resilience", () => {
  it("offers to retry when the queue can't be loaded", async () => {
    let failing = true;
    serve((path, init) =>
      path === "/api/moderation/reports" && failing ? { status: 500, body: {} } : defaultHandler(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/couldn't be loaded/);
    failing = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /Appears under 18/ })).toBeTruthy();
    // Still signed in: the header is still there.
    expect(screen.getByText(/Mod Max · Moderator/)).toBeTruthy();
  });

  it("sends one copy however quickly the media button is tapped", async () => {
    let release: () => void = () => undefined;
    serve(defaultHandler);
    const respond = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/media")) await new Promise<void>((resolve) => (release = resolve));
      return respond ? respond(input, init) : new Response("{}");
    });
    const user = await openReport();
    const button = within(screen.getByRole("region", { name: "Chat" })).getByRole("button", {
      name: /View in Telegram/,
    });
    await user.click(button);
    await user.click(button);
    await user.click(button);
    release();
    await screen.findByText(/queued for deletion after 10 minutes/);
    // Count every request made, including any still waiting for an answer.
    const sent = vi.mocked(fetch).mock.calls.filter(([input]) => String(input).endsWith("/media"));
    expect(sent).toHaveLength(1);
  });

  it("clears the missing-rule message once a rule is chosen", async () => {
    serve(defaultHandler);
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Warn" }));
    await user.click(screen.getByRole("button", { name: "Send warning" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Choose the rule/);
    await user.selectOptions(screen.getByLabelText(/Rule broken/), "spam");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a report that answers after the moderator went back", async () => {
    let release: () => void = () => undefined;
    const queue: QueueItem[] = [...QUEUE, { ...SPAM_REPORT }];
    serve((path, init) => {
      if (path === "/api/moderation/reports") return { status: 200, body: queue };
      if (path === "/api/moderation/reports/8") return { status: 404, body: { error: "not_found" } };
      return defaultHandler(path, init);
    });
    const respond = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input) === "/api/moderation/reports/8") await new Promise<void>((resolve) => (release = resolve));
      return respond ? respond(input, init) : new Response("{}");
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Spam or scam/ }));
    // Back to the queue before report 8 answers, then open report 7.
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
    await screen.findByRole("article", { name: "Report 7" });
    release(); // report 8's late "not found"
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("article", { name: "Report 7" })).toBeTruthy();
    expect(screen.queryByText("That report wasn't found.")).toBeNull();
  });
});

const ACCOUNT = {
  id: 42,
  person: { ...person("Moon Child"), status: "banned" },
  suspended_until: null,
  record: { actions: [], reports_received: 1, reports_open: 1 },
  reports_received: [
    { id: 7, reason: "under_18", kind: "chat", status: "open", outcome: null, created_at: "2026-11-21T12:00:00Z" },
  ],
  reports_made: [],
};

const THREADS = [
  {
    kind: "chat",
    ref: 5,
    partner_nickname: "Night Owl",
    first_at: "2026-11-21T11:00:00Z",
    last_at: "2026-11-21T11:05:00Z",
    messages: 2,
  },
];

function lookupHandler(role: "moderator" | "admin") {
  return (path: string, init: RequestInit): { status: number; body: unknown } => {
    if (path === "/api/moderation/me") return { status: 200, body: { role, nickname: "Staff Sam" } };
    if (path.startsWith("/api/moderation/accounts?query=")) {
      const query = decodeURIComponent(path.split("=")[1] ?? "");
      return { status: 200, body: query === "abcdefg" ? [{ id: 42, public_id: "abcdefg", nickname: "Moon Child", status: "banned" }] : [] };
    }
    if (path === "/api/moderation/accounts/42") return { status: 200, body: ACCOUNT };
    if (path === "/api/moderation/accounts/42/action") return { status: 200, body: { result: "applied" } };
    if (path === "/api/moderation/accounts/42/threads") return { status: 200, body: THREADS };
    if (path === "/api/moderation/accounts/42/threads/open") {
      const [first, second] = REVIEW.messages;
      return { status: 200, body: [{ ...first, sender: "account" }, { ...second, sender: "partner" }] };
    }
    if (path === "/api/moderation/accounts/42/media") return { status: 200, body: { deleted_after_seconds: 600 } };
    return defaultHandler(path, init);
  };
}

async function openAccount(role: "moderator" | "admin") {
  serve(lookupHandler(role));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Lookup" }));
  await user.type(screen.getByLabelText(/RealChat ID/), "abcdefg");
  await user.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByRole("article", { name: "Account 42" });
  return user;
}

describe("account lookup", () => {
  it("says when nothing is found", async () => {
    serve(lookupHandler("moderator"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Lookup" }));
    await user.type(screen.getByLabelText(/RealChat ID/), "zzzzzzz");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("No account found.")).toBeTruthy();
  });

  it("opens the account; a moderator can't lift a ban", async () => {
    await openAccount("moderator");
    expect(within(screen.getByRole("region", { name: "Account" })).getByText("Banned")).toBeTruthy();
    const received = screen.getByRole("region", { name: "Reports received" });
    expect(within(received).getByRole("button", { name: /Appears under 18/ })).toBeTruthy();
    // Only admins lift bans, and moderators get no stored chats.
    expect(screen.queryByRole("button", { name: "Lift restriction" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Stored chats" })).toBeNull();
  });

  it("lets an admin lift a ban", async () => {
    const user = await openAccount("admin");
    await user.click(screen.getByRole("button", { name: "Lift restriction" }));
    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalledWith(
      "Lift the restriction on Moon Child?",
      expect.any(Function),
    );
    await waitFor(() => expect(bodyOf(actionCall())).toEqual({ kind: "lift" }));
    expect(actionCall()?.path).toBe("/api/moderation/accounts/42/action");
    expect(await screen.findByText("Restriction lifted; they'll be notified.")).toBeTruthy();
  });

  it("shows the result of acting on a report opened from the account", async () => {
    const user = await openAccount("moderator");
    await user.click(within(screen.getByRole("region", { name: "Reports received" })).getByRole("button"));
    await screen.findByRole("article", { name: "Report 7" });
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    await screen.findByRole("article", { name: "Account 42" });
    expect(await screen.findByText("Report closed with no action.")).toBeTruthy();
  });

  it("opens a report from the account and goes back to it", async () => {
    const user = await openAccount("moderator");
    await user.click(within(screen.getByRole("region", { name: "Reports received" })).getByRole("button"));
    await screen.findByRole("article", { name: "Report 7" });
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect(await screen.findByRole("article", { name: "Account 42" })).toBeTruthy();
  });

  it("lets an admin open stored chats only with a reason", async () => {
    const user = await openAccount("admin");
    const stored = screen.getByRole("region", { name: "Stored chats" });
    await user.click(within(stored).getByRole("button", { name: "Open stored chats" }));
    expect((await within(stored).findByRole("alert")).textContent).toMatch(/at least 5 characters/);
    expect(calls.some((call) => call.path.endsWith("/threads"))).toBe(false);

    await user.type(within(stored).getByLabelText(/Reason/), "Appeal from support");
    await user.click(within(stored).getByRole("button", { name: "Open stored chats" }));
    const thread = await within(stored).findByRole("button", { name: /Chat with Night Owl/ });
    expect(bodyOf(calls.find((call) => call.path.endsWith("/threads")))).toEqual({ reason: "Appeal from support" });

    await user.click(thread);
    const messages = await within(stored).findByRole("list", { name: "Messages" });
    // Labelled from the account's side, not as a report.
    expect(within(messages).queryByText(/Reporter|Reported/)).toBeNull();
    expect(within(messages).getAllByText(/^(Account|Partner)$/).length).toBe(2);
    expect(bodyOf(calls.find((call) => call.path.endsWith("/threads/open")))).toEqual({
      reason: "Appeal from support",
      kind: "chat",
      ref: 5,
    });
    await user.click(within(messages).getByRole("button", { name: /View in Telegram/ }));
    expect(await within(stored).findByText(/queued for deletion after 10 minutes/)).toBeTruthy();
    expect(bodyOf(calls.find((call) => call.path.endsWith("/accounts/42/media")))).toEqual({
      reason: "Appeal from support",
      source: "chat",
      item_id: 1,
    });
  });

  it("ignores a search that answers after switching to Reports", async () => {
    let release: () => void = () => undefined;
    serve(lookupHandler("moderator"));
    const respond = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).startsWith("/api/moderation/accounts?query=")) {
        await new Promise<void>((resolve) => (release = resolve));
      }
      return respond ? respond(input, init) : new Response("{}");
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Lookup" }));
    await user.type(screen.getByLabelText(/RealChat ID/), "abcdefg");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.click(screen.getByRole("button", { name: "Reports" }));
    await screen.findByRole("region", { name: "Open reports" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("article", { name: "Account 42" })).toBeNull();
    expect(screen.getByRole("region", { name: "Open reports" })).toBeTruthy();
  });
});

describe("opening from an alert", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("opens the report named in the address, and Back returns to the queue", async () => {
    window.history.replaceState(null, "", "/moderation/?report=7");
    serve(defaultHandler);
    render(<App />);
    expect(await screen.findByRole("article", { name: "Report 7" })).toBeTruthy();
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect(await screen.findByRole("region", { name: "Open reports" })).toBeTruthy();
  });

  it("ignores an address that isn't a report id", async () => {
    window.history.replaceState(null, "", "/moderation/?report=abc");
    serve(defaultHandler);
    render(<App />);
    expect(await screen.findByRole("region", { name: "Home" })).toBeTruthy();
  });
});

const USER_ROW = {
  id: 42,
  public_id: "abcdefg",
  nickname: "Moon Child",
  age: 25,
  gender: "female",
  country_code: "IN",
  status: "active",
  role: "user",
  vip_until: "2026-12-30T00:00:00Z",
  coins: 20,
  last_active_at: "2026-11-21T12:00:00Z",
  chats_30d: 5,
  joined_at: "2026-10-01T12:00:00Z",
  reports_received: 2,
};

function usersHandler(total: number) {
  return (path: string, init: RequestInit): { status: number; body: unknown } => {
    if (path.startsWith("/api/moderation/users?")) {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      return {
        status: 200,
        body: { rows: [{ ...USER_ROW, id: 42 + page, nickname: `User ${page}` }], total, page, page_size: 1 },
      };
    }
    return lookupHandler("admin")(path, init);
  };
}

describe("the user directory", () => {
  it("is offered to admins only", async () => {
    serve(lookupHandler("moderator"));
    render(<App />);
    await screen.findByRole("button", { name: "Lookup" });
    expect(screen.queryByRole("button", { name: "Users" })).toBeNull();
  });

  it("sends only the filters that are set, and loads more pages", async () => {
    serve(usersHandler(2));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    expect(await screen.findByText(/2 users/)).toBeTruthy();
    expect(calls.at(-1)?.path).toBe("/api/moderation/users?sort=newest&descending=true&page=0");

    await user.click(screen.getByText("Filters"));
    await user.selectOptions(screen.getByLabelText("VIP"), "true");
    await user.type(screen.getByLabelText(/Country/), "in");
    await user.selectOptions(screen.getByLabelText("Sort by"), "chats");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(calls.at(-1)?.path).toBe(
        "/api/moderation/users?vip=true&country=IN&sort=chats&descending=true&page=0",
      ),
    );

    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("button", { name: /User 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /User 0/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("opens an account and goes back with the filters kept", async () => {
    serve(usersHandler(1));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    await user.type(screen.getByLabelText(/Search by RealChat ID or nickname/), "moon");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(await screen.findByRole("button", { name: /User 0/ }));
    await screen.findByRole("article", { name: "Account 42" });
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect((await screen.findByLabelText(/Search by RealChat ID or nickname/) as HTMLInputElement).value).toBe("moon");
    await waitFor(() => expect(calls.at(-1)?.path).toContain("query=moon"));
  });

  it("clearing reloads even when nothing was set", async () => {
    serve(usersHandler(1));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    await screen.findByText(/1 user/);
    const before = calls.length;
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(calls.length).toBe(before + 1));
    expect(await screen.findByRole("button", { name: /User 0/ })).toBeTruthy();
  });

  it("retries a page that failed instead of skipping it", async () => {
    let failPage1 = true;
    serve((path, init) => {
      if (path.startsWith("/api/moderation/users?") && path.endsWith("page=1") && failPage1) {
        return { status: 500, body: {} };
      }
      return usersHandler(3)(path, init);
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    await user.click(await screen.findByRole("button", { name: "Load more" }));
    const alert = await screen.findByRole("alert");
    // No Load more while a page has failed, so page 1 can't be skipped.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    failPage1 = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /User 1/ })).toBeTruthy();
    const pages = calls.filter((call) => call.path.startsWith("/api/moderation/users?")).map((call) => call.path.split("page=")[1]);
    expect(pages).toEqual(["0", "1", "1"]);
  });

  it("clears the old count when new filters are applied", async () => {
    let release: () => void = () => undefined;
    serve(usersHandler(1));
    const respond = vi.mocked(fetch).getMockImplementation();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    await screen.findByText(/1 user/);
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      await new Promise<void>((resolve) => (release = resolve));
      return respond ? respond(input, init) : new Response("{}");
    });
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.queryByText(/1 user/)).toBeNull();
    release();
    expect(await screen.findByText(/1 user/)).toBeTruthy();
  });
});

const GROWTH = {
  period: "30d",
  bucket_days: 1,
  buckets: [
    { start: "2026-11-21", signups: 2, onboarded: 1, vip_purchases: 0, active: 3, active_7d: 4, active_30d: 5 },
    { start: "2026-11-22", signups: 7, onboarded: 6, vip_purchases: 1, active: 8, active_7d: 9, active_30d: 10 },
  ],
  totals: {
    by_status: { active: 12, banned: 1 },
    onboarded: 11,
    vip_now: 2,
    active_today: 8,
    active_7d: 9,
    active_30d: 10,
  },
};

const YEARLY = {
  ...GROWTH,
  period: "12m",
  bucket_days: 7,
  buckets: [
    { start: "2025-12-29", signups: 4, onboarded: 3, vip_purchases: 2, active: 20, active_7d: 20, active_30d: 40 },
    { start: "2026-01-05", signups: 5, onboarded: 4, vip_purchases: 1, active: 21, active_7d: 21, active_30d: 41 },
  ],
};

const NO_REPORTS = { spam: 0, harassment: 0, sexual: 0, under_18: 0, threats: 0, other: 0 };
const NO_ACTIONS = { close: 0, warn: 0, suspend: 0, ban: 0, lift: 0 };

const MODERATION = {
  period: "30d",
  bucket_days: 1,
  buckets: [
    { start: "2026-11-21", reports: { ...NO_REPORTS, spam: 2 } },
    { start: "2026-11-22", reports: { ...NO_REPORTS, harassment: 1, other: 3 } },
  ],
  backlog: { open: 4, urgent: 1, oldest_open_at: "2026-11-12T06:30:00Z" },
  handling: { closed: 2, action_taken: 1, no_action: 1, median_seconds: 738000, longest_seconds: 1468800 },
  moderators: [
    { nickname: "Mod Max", public_id: "mmmmmmm", actions: { ...NO_ACTIONS, warn: 2, ban: 1 }, total: 3 },
    { nickname: null, public_id: null, actions: { ...NO_ACTIONS, close: 1 }, total: 1 },
  ],
  most_reported: [
    { id: 42, nickname: "Moon Child", public_id: "abcdefg", status: "banned", reports: 3, open: 1, findable: true },
    { id: 43, nickname: null, public_id: null, status: "deleted", reports: 1, open: 1, findable: false },
  ],
};

const NO_REFUNDS = { account_deleted: 0, admin: 0, telegram: 0 };

const REVENUE = {
  period: "30d",
  bucket_days: 1,
  buckets: [
    {
      start: "2026-11-21",
      coin_stars: 100,
      vip_stars: 780,
      coin_packs: 1,
      vip_passes: 1,
      first_vip: 1,
      refunds: NO_REFUNDS,
      refunded_stars: 0,
    },
    {
      start: "2026-11-22",
      coin_stars: 250,
      vip_stars: 0,
      coin_packs: 2,
      vip_passes: 0,
      first_vip: 0,
      refunds: { admin: 1, telegram: 2, account_deleted: 4 },
      refunded_stars: 300,
    },
  ],
  totals: { stars: 5000, refunds_due: 1, refunds_due_stars: 780, vip_buyers: 3, repeat_vip_buyers: 1, onboarded: 40 },
};

const NO_COINS = {
  welcome_bonus: 0,
  referral_reward: 0,
  daily_reward: 0,
  paid_match: 0,
  admin_grant: 0,
  admin_correction: 0,
  account_deleted: 0,
  direct_message: 0,
  chat_request: 0,
  activity_alert: 0,
  activity_alert_refund: 0,
  coin_purchase: 0,
  vip_coins: 0,
  purchase_refund: 0,
};
const NO_SEARCHES = { matched: 0, timed_out: 0, cancelled: 0, ended: 0 };

const ECONOMY = {
  period: "30d",
  bucket_days: 1,
  buckets: [
    {
      start: "2026-11-21",
      coins: { ...NO_COINS, welcome_bonus: 50, paid_match: 4 },
      chats: 3,
      searches: { ...NO_SEARCHES, matched: 6, timed_out: 2 },
    },
    {
      start: "2026-11-22",
      coins: { ...NO_COINS, coin_purchase: 100, direct_message: 3, admin_correction: 10 },
      chats: 1,
      searches: { ...NO_SEARCHES, matched: 1, cancelled: 1 },
    },
  ],
  coins: { ...NO_COINS, welcome_bonus: 50, coin_purchase: 100, paid_match: 4, direct_message: 3, admin_correction: 10 },
  circulating: 900,
  chat_lengths: { count: 4, average_seconds: 750, median_seconds: 600 },
  paid_searches: 2,
  waits: { count: 7, average_seconds: 45, median_seconds: 30 },
};

const ENGAGEMENT = {
  period: "30d",
  bucket_days: 1,
  buckets: [
    { start: "2026-11-21", chat_user_days: 2, chat_seconds: 2400 },
    { start: "2026-11-22", chat_user_days: 0, chat_seconds: 0 },
  ],
  funnel: { signed_up: 20, onboarded: 15, chatted: 10, purchased: 2 },
  frequency: {
    measured_since: "2026-11-24",
    not_measured: 3,
    first_7_days: { users: 5, groups: { "0": 1, "1": 2, "2-3": 1, "4-7": 1 }, average: 2.4 },
    first_30_days: { users: 0, groups: { "0": 0, "1": 0, "2-3": 0, "4-7": 0, "8-14": 0, "15+": 0 }, average: null },
    returned: [
      { days: 1, users: 8, returned: 4 },
      { days: 7, users: 5, returned: 3 },
      { days: 30, users: 0, returned: 0 },
    ],
  },
  habit: { days: 10, average_daily: 4.5, active: 18 },
  chat_time: {
    user_days: 7,
    recorded_user_days: 6,
    active_user_days: 24,
    average_seconds: 1500,
    median_seconds: 1200,
    groups: { "under 10": 1, "10-30": 3, "30-60": 1, "60-120": 0, "120+": 1 },
  },
  invites: { used: 4, onboarded: 3, rewarded: 2, not_rewarded: 1, coins_paid: 40 },
};

function analyticsHandler(role: "moderator" | "admin") {
  return (path: string, init: RequestInit): { status: number; body: unknown } => {
    if (path.startsWith("/api/moderation/analytics/growth?")) {
      return { status: 200, body: path.endsWith("period=12m") ? YEARLY : GROWTH };
    }
    const weekly = path.endsWith("period=12m");
    if (path.startsWith("/api/moderation/analytics/moderation?")) {
      return { status: 200, body: weekly ? { ...MODERATION, period: "12m", bucket_days: 7 } : MODERATION };
    }
    if (path.startsWith("/api/moderation/analytics/economy?")) {
      return { status: 200, body: weekly ? { ...ECONOMY, period: "12m", bucket_days: 7 } : ECONOMY };
    }
    if (path.startsWith("/api/moderation/analytics/engagement?")) {
      return { status: 200, body: weekly ? { ...ENGAGEMENT, period: "12m", bucket_days: 7 } : ENGAGEMENT };
    }
    if (path.startsWith("/api/moderation/analytics/revenue?")) {
      return { status: 200, body: weekly ? { ...REVENUE, period: "12m", bucket_days: 7 } : REVENUE };
    }
    return lookupHandler(role)(path, init);
  };
}

function tableCells(region: string): (string | null)[] {
  const chart = screen.getByRole("region", { name: region });
  return within(within(chart).getByRole("table")).getAllByRole("cell").map((cell) => cell.textContent);
}

describe("duration", () => {
  it("rounds before choosing seconds or minutes", () => {
    expect([duration(45), duration(59.4), duration(59.6), duration(750), duration(738000)]).toEqual([
      "45 s",
      "59 s",
      "1 min",
      "13 min",
      "8 d 13 h",
    ]);
  });
});

describe("analytics", () => {
  beforeEach(() => {
    // jsdom has no ResizeObserver; the chart container only needs it to exist.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  it("is offered to admins only", async () => {
    serve(analyticsHandler("moderator"));
    render(<App />);
    await screen.findByRole("button", { name: "Lookup" });
    expect(screen.queryByRole("button", { name: "Analytics" })).toBeNull();
  });

  it("shows the figures and each chart's data, and changes the period", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    const now = await screen.findByRole("list", { name: "Now" });
    const figures = within(now).getAllByRole("listitem").map((item) => item.textContent);
    expect(figures).toContain("8 active today");
    expect(figures).toContain("1 banned");
    expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/growth?period=30d");

    expect(tableCells("Sign-ups and finished onboardings")).toEqual(["2", "1", "7", "6"]);
    expect(tableCells("Active users")).toEqual(["3", "4", "5", "8", "9", "10"]);
    expect(tableCells("VIP passes bought")).toEqual(["0", "1"]);
    expect(figures).toContain("9 active in the last 7 days");

    await user.selectOptions(screen.getByLabelText("Period"), "12m");
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/growth?period=12m"));
    // Weeks, with their year, across New Year.
    const signups = await screen.findByRole("region", { name: "Sign-ups and finished onboardings" });
    const weeks = within(within(signups).getByRole("table")).getAllByRole("rowheader").map((cell) => cell.textContent);
    expect(weeks[0]).toMatch(/^Week of .*2025/);
    expect(weeks[1]).toMatch(/^Week of .*2026/);
    expect(tableCells("Active users")).toEqual(["20", "20", "40", "21", "21", "41"]);
  });

  it("shows moderation figures, and opens a most-reported account and comes back", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.selectOptions(screen.getByLabelText("Period"), "7d");
    await user.click(screen.getByRole("button", { name: "Moderation" }));
    expect(screen.getByRole("button", { name: "Moderation" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/moderation?period=7d"));

    const now = await screen.findByRole("list", { name: "Now" });
    expect(within(now).getAllByRole("listitem").map((item) => item.textContent)).toContain("4 open reports");
    const decisions = within(screen.getByRole("list", { name: "Decisions in the period" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(decisions).toContain("8 d 13 h median time to a decision");
    expect(decisions).toContain("17 d longest time to a decision");
    // Reasons in order: spam, harassment, sexual, under 18, threats, other.
    expect(tableCells("Reports by reason")).toEqual(["2", "0", "0", "0", "0", "0", "0", "1", "0", "0", "0", "3"]);
    // Warnings, suspensions, bans, lifted, closed, total.
    expect(tableCells("Actions by moderator")).toEqual(["2", "0", "1", "0", "0", "3", "0", "0", "0", "0", "1", "1"]);
    const moderators = screen.getByRole("region", { name: "Actions by moderator" });
    expect(within(moderators).getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual([
      "Mod Max · mmmmmmm",
      "Deleted account",
    ]);

    const reported = screen.getByRole("region", { name: "Most-reported accounts" });
    // A deleted account is listed but can't be opened.
    expect(within(reported).getByText("Deleted account")).toBeTruthy();
    expect(within(reported).getAllByRole("button")).toHaveLength(1);
    await user.click(within(reported).getByRole("button", { name: /Moon Child · abcdefg/ }));
    await screen.findByRole("article", { name: "Account 42" });
    expect(screen.queryByRole("region", { name: "Most-reported accounts" })).toBeNull();
    // An admin section belongs to More in the bottom bar.
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-current")).toBe("page");

    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    // The same dashboard and period as before.
    await screen.findByRole("region", { name: "Most-reported accounts" });
    expect(screen.getByRole("button", { name: "Moderation" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("Period") as HTMLSelectElement).value).toBe("7d");
    expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/moderation?period=7d");
  });

  it("shows revenue, refunds, and VIP conversion", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.selectOptions(screen.getByLabelText("Period"), "7d");
    await user.click(screen.getByRole("button", { name: "Revenue" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/revenue?period=7d"));

    const period = await screen.findByRole("list", { name: "In the period" });
    expect(within(period).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "⭐ 1130 Stars paid and kept",
      "⭐ 300 Stars refunded",
    ]);
    const allTime = within(screen.getByRole("list", { name: "All time" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(allTime).toContain("7.5% of onboarded accounts have bought VIP (3 of 40)");
    expect(allTime).not.toContain("1 refund due (⭐ 780)");
    // Owed now, not a total.
    const owed = within(screen.getByRole("list", { name: "Now" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(owed).toEqual(["1 refund due (⭐ 780)"]);
    expect(screen.getByText("The charts below are by day in the selected period.")).toBeTruthy();
    expect(tableCells("Stars paid")).toEqual(["100", "780", "250", "0"]);
    expect(tableCells("Purchases")).toEqual(["1", "1", "2", "0"]);
    expect(tableCells("First-time VIP buyers")).toEqual(["1", "0"]);
    // By an admin, by Telegram, account deleted.
    expect(tableCells("Refunds")).toEqual(["0", "0", "0", "1", "2", "4"]);
    expect(tableCells("Stars refunded")).toEqual(["0", "300"]);
  });

  it("shows coins, chats, and searches", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.click(screen.getByRole("button", { name: "Economy & matching" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/economy?period=30d"));

    const coins = await screen.findByRole("list", { name: "Coins in the period" });
    expect(within(coins).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "150 earned",
      "7 spent",
      "10 taken back (corrections, deleted accounts, refunds)",
    ]);
    expect(within(screen.getByRole("list", { name: "Coins now" })).getByRole("listitem").textContent).toBe(
      "900 coins held by users now",
    );
    // Welcome bonus, daily reward, invites, bought, with VIP, alert refunds, admin grants.
    expect(tableCells("Coins earned")).toEqual(["50", "0", "0", "0", "0", "0", "0", "0", "0", "0", "100", "0", "0", "0"]);
    // Paid chats, direct messages, chat requests, activity alerts.
    expect(tableCells("Coins spent")).toEqual(["4", "0", "0", "0", "0", "3", "0", "0"]);

    const matching = within(screen.getByRole("list", { name: "Matching in the period" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(matching).toEqual([
      "4 chats started",
      "13 min average completed chat (median 10 min)",
      "10 searches ended",
      "70.0% found a match",
      "20.0% timed out",
      "2 paid searches",
      "45 s average wait for a match (median 30 s)",
    ]);
    expect(tableCells("Chats started")).toEqual(["3", "1"]);
    // Matched, timed out, cancelled, ended another way.
    expect(tableCells("Searches by how they ended")).toEqual(["6", "2", "0", "0", "1", "0", "1", "0"]);
  });

  it("shows the funnel, how often and how long people use RealChat, and invites", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.click(screen.getByRole("button", { name: "Users & engagement" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/analytics/engagement?period=30d"));

    const funnel = await screen.findByRole("list", { name: "Funnel" });
    expect(within(funnel).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "20 started the bot",
      "15 finished onboarding (75.0%)",
      "10 had a first chat (50.0%)",
      "2 made a purchase (10.0%)",
    ]);
    expect(screen.getByText(/3 sign-ups in this period are from before then and aren't measured/)).toBeTruthy();
    expect(
      within(screen.getByRole("list", { name: "Came back" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "50.0% came back within 1 day (4 of 8)",
      "60.0% came back within 7 days (3 of 5)",
      "Not yet came back within 30 days",
    ]);
    const first7 = screen.getByRole("table", { name: "Days active in the first 7 days, by days active" });
    expect(within(first7).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["1", "2", "1", "1"]);
    expect(screen.getByText("No measured sign-up in this period has had 30 days yet.")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Daily habit" })).getByRole("listitem").textContent).toBe(
      "4.5 active on an average day, of 18 active in the last 10 days (25.0%)",
    );

    expect(
      within(screen.getByRole("list", { name: "Time in chats in the period" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["25 min average a day (median 20 min)", "25.0% of active days included a chat (6 of 24)"]);
    const byTime = screen.getByRole("table", { name: "Days by time in chats" });
    // Person-days, not people: someone who chatted on two days counts twice.
    expect(within(byTime).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Time in chats that day",
      "Person-days",
    ]);
    expect(within(byTime).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["1", "3", "1", "0", "1"]);
    // No one chatted on the second day: no average, not 0.
    expect(tableCells("Average minutes in chats")).toEqual(["20", "—"]);
    expect(tableCells("People chatting")).toEqual(["2", "0"]);

    expect(
      within(screen.getByRole("list", { name: "Invites in the period" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["4 invite links used", "3 of them finished onboarding", "2 rewards paid (40 coins)", "1 not rewarded"]);
  });

  it("shows every dashboard by week over 12 months", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.selectOptions(screen.getByLabelText("Period"), "12m");
    for (const [dashboard, chart] of [
      ["Moderation", "Reports by reason"],
      ["Revenue", "Stars paid"],
      ["Economy & matching", "Coins earned"],
      ["Users & engagement", "People chatting"],
    ] as const) {
      await user.click(screen.getByRole("button", { name: dashboard }));
      const region = await screen.findByRole("region", { name: chart });
      const weeks = within(within(region).getByRole("table")).getAllByRole("rowheader").map((cell) => cell.textContent);
      expect(weeks.every((week) => week?.startsWith("Week of "))).toBe(true);
      expect(within(region).getAllByRole("columnheader")[0]?.textContent).toBe("Week");
      expect(screen.getByText("The charts below are by week in the selected period.")).toBeTruthy();
    }
  });

  it("leaves out the daily habit before any day of use is recorded", async () => {
    serve((path, init) =>
      path.startsWith("/api/moderation/analytics/engagement?")
        ? {
            status: 200,
            body: {
              ...ENGAGEMENT,
              frequency: { ...ENGAGEMENT.frequency, measured_since: null },
              habit: { days: 0, average_daily: null, active: 0 },
            },
          }
        : analyticsHandler("admin")(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.click(screen.getByRole("button", { name: "Users & engagement" }));
    expect(await screen.findByText("Days of use aren't recorded yet.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Daily habit" })).toBeNull();
  });

  it("offers to try again when a dashboard can't be loaded", async () => {
    let failing = true;
    serve((path, init) =>
      path.startsWith("/api/moderation/analytics/revenue?") && failing
        ? { status: 500, body: { error: "error" } }
        : analyticsHandler("admin")(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.click(screen.getByRole("button", { name: "Revenue" }));
    expect(await screen.findByText("The analytics couldn't be loaded.")).toBeTruthy();
    // The growth figures loaded before aren't shown for revenue.
    expect(screen.queryByRole("list", { name: "Now" })).toBeNull();
    failing = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("list", { name: "All time" })).toBeTruthy();
  });

  it("never shows earlier figures next to a failure for the same dashboard", async () => {
    let failing = false;
    let hold: (() => void) | null = null;
    const respond = analyticsHandler("admin");
    serve((path, init) => {
      if (path.startsWith("/api/moderation/analytics/revenue?") && failing) return { status: 500, body: { error: "error" } };
      return respond(path, init);
    });
    // Moderation's response is held, so Growth's earlier result is still the latest one
    // loaded when Growth is chosen again.
    const plain = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("/analytics/moderation?")) await new Promise<void>((resolve) => (hold = resolve));
      return plain ? plain(input, init) : new Response("{}");
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    await screen.findByRole("list", { name: "Now" });
    await user.click(screen.getByRole("button", { name: "Revenue" }));
    await screen.findByRole("list", { name: "All time" });
    failing = true;
    await user.click(screen.getByRole("button", { name: "Moderation" }));
    await user.click(screen.getByRole("button", { name: "Revenue" }));
    expect(await screen.findByText("The analytics couldn't be loaded.")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "All time" })).toBeNull();
    act(() => hold?.());
  });
});

const SETTINGS = [
  {
    key: "match_search_timeout_seconds",
    group: "Matching",
    label: "Search time limit",
    unit: "seconds",
    note: "",
    switch: false,
    value: 120,
    default: 120,
    minimum: 30,
    maximum: 1800,
  },
  {
    key: "daily_reward_on",
    group: "Coins & rewards",
    label: "Daily reward",
    unit: "",
    note: "",
    switch: true,
    value: 1,
    default: 1,
    minimum: 0,
    maximum: 1,
  },
  {
    key: "paid_match_coins",
    group: "Paid features",
    label: "Paid chat: price",
    unit: "coins",
    note: "charged only on a match",
    switch: false,
    value: 5,
    default: 2,
    minimum: 1,
    maximum: 1000,
  },
];

const HISTORY = [
  {
    at: "2026-12-01T10:00:00Z",
    nickname: "Admin Ann",
    deleted: false,
    old_value: "2",
    new_value: "5",
    reason: "Weekend promo",
  },
  { at: "2026-11-25T10:00:00Z", nickname: null, deleted: false, old_value: "4", new_value: "3", reason: null },
  { at: "2026-11-20T10:00:00Z", nickname: null, deleted: true, old_value: "3", new_value: "4", reason: null },
];

function settingsHandler(role: "moderator" | "admin", change: { status: number; body: unknown } = { status: 200, body: { old: 5, value: 7 } }) {
  return (path: string, init: RequestInit): { status: number; body: unknown } => {
    if (path === "/api/moderation/settings") return { status: 200, body: SETTINGS };
    if (path.endsWith("/history")) return { status: 200, body: HISTORY };
    if (path.startsWith("/api/moderation/settings/") && init.method === "POST") return change;
    return lookupHandler(role)(path, init);
  };
}

async function openSettings(role: "moderator" | "admin" = "admin", change?: { status: number; body: unknown }) {
  serve(settingsHandler(role, change));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("region", { name: "Matching" });
  return user;
}

describe("settings", () => {
  it("is offered to admins only", async () => {
    serve(settingsHandler("moderator"));
    render(<App />);
    await screen.findByRole("button", { name: "Lookup" });
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
  });

  it("lists the settings by group, and searches them", async () => {
    const user = await openSettings();
    expect(calls.at(-1)?.path).toBe("/api/moderation/settings");
    const paid = screen.getByRole("region", { name: "Paid features" });
    // The label and its range and note, then the value at the end ("Default" if unchanged).
    expect(within(paid).getByRole("button").textContent).toBe(
      "Paid chat: price1–1,000 · charged only on a match 5 coins",
    );
    const matching = screen.getByRole("region", { name: "Matching" });
    expect(within(matching).getByRole("button").textContent).toBe("Search time limit30–1,800Default 120 seconds");
    expect(within(screen.getByRole("region", { name: "Coins & rewards" })).getByRole("button").textContent).toBe(
      "Daily rewardDefault On",
    );

    await user.type(screen.getByLabelText("Search settings"), "price");
    expect(screen.queryByRole("region", { name: "Matching" })).toBeNull();
    expect(screen.getByRole("region", { name: "Paid features" })).toBeTruthy();
    await user.clear(screen.getByLabelText("Search settings"));
    await user.type(screen.getByLabelText("Search settings"), "nothing like this");
    expect(screen.getByText("No setting matches “nothing like this”.")).toBeTruthy();
  });

  it("changes a setting after Telegram's confirmation, and shows its history", async () => {
    const user = await openSettings();
    await user.type(screen.getByLabelText("Search settings"), "price");
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/settings/paid_match_coins/history"));
    const history = await screen.findByRole("region", { name: "History" });
    await within(history).findByText(/Weekend promo/);
    expect(within(history).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      `2 coins → 5 coins${when("2026-12-01T10:00:00Z")} · Admin Ann · “Weekend promo”`,
      // An admin who hasn't set a nickname, and one whose account was deleted.
      `4 coins → 3 coins${when("2026-11-25T10:00:00Z")} · Unnamed admin`,
      `3 coins → 4 coins${when("2026-11-20T10:00:00Z")} · Deleted account`,
    ]);

    const input = screen.getByLabelText(/New value/);
    await user.clear(input);
    await user.type(input, "7");
    await user.type(screen.getByLabelText(/Reason/), "  Holiday  ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalledWith(
      "Change “Paid chat: price” from 5 coins to 7 coins?",
      expect.any(Function),
    );
    const sent = calls.find((call) => call.init.method === "POST");
    expect(sent?.path).toBe("/api/moderation/settings/paid_match_coins");
    expect(JSON.parse(String(sent?.init.body))).toEqual({ value: 7, expected: 5, reason: "Holiday" });
    expect(await screen.findByText("Saved.")).toBeTruthy();
    // The history is loaded again.
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/settings/paid_match_coins/history"));

    // Back to the list, with the search kept.
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect((await screen.findByLabelText<HTMLInputElement>("Search settings")).value).toBe("price");
  });

  it("refuses values outside the range, and sends nothing when not confirmed", async () => {
    const user = await openSettings();
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    const input = await screen.findByLabelText(/New value/);
    await user.clear(input);
    await user.type(input, "1001");
    expect(screen.getByText("Enter a whole number from 1 to 1,000.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
    await user.clear(input);
    await user.type(input, "8");
    confirmAnswer = false;
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(calls.some((call) => call.init.method === "POST")).toBe(false);
  });

  it("says when someone changed it meanwhile", async () => {
    const user = await openSettings("admin", { status: 409, body: { error: "changed" } });
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    const input = await screen.findByLabelText(/New value/);
    await user.clear(input);
    await user.type(input, "9");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Someone changed this setting meanwhile. Go back and open it again."),
    ).toBeTruthy();
  });

  it("stays where the admin went when a save answers late", async () => {
    const user = await openSettings();
    let release: (() => void) | undefined;
    const respond = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method === "POST") await new Promise<void>((resolve) => (release = resolve));
      return respond ? respond(input, init) : new Response("{}");
    });
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    const input = await screen.findByLabelText(/New value/);
    await user.clear(input);
    await user.type(input, "7");
    await user.click(screen.getByRole("button", { name: "Save" }));
    // Back to the list before the server answers.
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    await screen.findByLabelText("Search settings");
    await act(async () => release?.());
    expect(screen.getByLabelText("Search settings")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "History" })).toBeNull();
  });

  it("switches an on/off setting", async () => {
    const user = await openSettings();
    await user.click(within(screen.getByRole("region", { name: "Coins & rewards" })).getByRole("button"));
    await user.click(await screen.findByLabelText("Off"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(window.Telegram?.WebApp?.showConfirm).toHaveBeenCalledWith(
      "Change “Daily reward” from On to Off?",
      expect.any(Function),
    );
    const sent = calls.find((call) => call.init.method === "POST");
    expect(JSON.parse(String(sent?.init.body))).toEqual({ value: 0, expected: 1 });
  });
});

const AUDIT_PERSON = (nickname: string, id: number, public_id: string) => ({
  id,
  nickname,
  public_id,
  cli: false,
  deleted: false,
  findable: true,
});
const CLI = { id: null, nickname: null, public_id: null, cli: true, deleted: false, findable: false };
const GONE = { id: 77, nickname: null, public_id: null, cli: false, deleted: true, findable: false };

const AUDIT_ENTRIES = [
  {
    id: 30,
    at: "2026-12-04T06:30:00Z",
    action: "account_banned",
    actor: AUDIT_PERSON("Admin Ann", 5, "aaaaaaa"),
    target: AUDIT_PERSON("Moon Child", 42, "abcdefg"),
    setting_key: null,
    old_value: "active",
    new_value: "spam",
    reason: null,
  },
  {
    id: 29,
    at: "2026-12-04T06:00:00Z",
    action: "setting_changed",
    actor: AUDIT_PERSON("Admin Ann", 5, "aaaaaaa"),
    target: null,
    setting_key: "paid_match_coins",
    old_value: "2",
    new_value: "5",
    reason: "Weekend promo",
  },
  {
    id: 28,
    at: "2026-12-03T06:00:00Z",
    action: "role_changed",
    actor: CLI,
    target: GONE,
    setting_key: null,
    old_value: "user",
    new_value: "moderator",
    reason: null,
  },
];
const OLDER_ENTRY = { ...AUDIT_ENTRIES[1], id: 12, at: "2026-11-30T06:00:00Z", reason: null };
const AUDIT_ACTORS = [
  { id: 5, nickname: "Admin Ann", public_id: "aaaaaaa", cli: false, deleted: false },
  { id: 6, nickname: null, public_id: "bbbbbbb", cli: false, deleted: false },
  { id: 77, nickname: null, public_id: null, cli: false, deleted: true },
  { id: null, nickname: null, public_id: null, cli: true, deleted: false },
];

function auditHandler(role: "moderator" | "admin") {
  return (path: string, init: RequestInit): { status: number; body: unknown } => {
    if (path === "/api/moderation/audit/actors") return { status: 200, body: AUDIT_ACTORS };
    if (path.startsWith("/api/moderation/audit?")) {
      if (path.includes("before=")) return { status: 200, body: { entries: [OLDER_ENTRY], older: null } };
      // Each filter gets its own page, so a stale list would show.
      if (path.includes("cli=true")) return { status: 200, body: { entries: [AUDIT_ENTRIES[2]], older: null } };
      if (path.includes("actor=5")) return { status: 200, body: { entries: [AUDIT_ENTRIES[0]], older: null } };
      return { status: 200, body: { entries: AUDIT_ENTRIES, older: 28 } };
    }
    return lookupHandler(role)(path, init);
  };
}

describe("audit log", () => {
  it("is offered to admins only", async () => {
    serve(auditHandler("moderator"));
    render(<App />);
    await screen.findByRole("button", { name: "Lookup" });
    expect(screen.queryByRole("button", { name: "Audit log" })).toBeNull();
  });

  it("lists entries in words, loads older ones, and opens an account", async () => {
    serve(auditHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Audit log" }));
    const list = await screen.findByRole("list", { name: "Entries" });
    await within(list).findByText(/banned/);
    expect(calls.some((call) => call.path === "/api/moderation/audit?")).toBe(true);
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      `Admin Ann · aaaaaaa banned Moon Child · abcdefg (Spam, scams, or advertising)${when("2026-12-04T06:30:00Z")}`,
      `Admin Ann · aaaaaaa changed paid match coins: 2 → 5${when("2026-12-04T06:00:00Z")} · “Weekend promo”`,
      `Server CLI changed the role of Deleted account: user → moderator${when("2026-12-03T06:00:00Z")}`,
    ]);
    // Only an account lookup can find is a button.
    expect(within(list).getAllByRole("button")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Load older" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/audit?before=28"));
    expect(await within(list).findAllByRole("listitem")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "Load older" })).toBeNull();

    await user.click(within(list).getByRole("button", { name: /banned Moon Child/ }));
    await screen.findByRole("article", { name: "Account 42" });
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-current")).toBe("page");
  });

  it("applies the filters, replaces the list, and keeps the filters after opening an account", async () => {
    serve(auditHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Audit log" }));
    const entries = () =>
      within(screen.getByRole("list", { name: "Entries" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent);
    await within(await screen.findByRole("list", { name: "Entries" })).findByText(/banned/);
    expect(
      within(screen.getByLabelText("Who acted"))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Anyone", "Admin Ann · aaaaaaa", "Unnamed account · bbbbbbb", "Deleted account", "Server CLI"]);

    await user.selectOptions(screen.getByLabelText("Who acted"), "Server CLI");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/moderation/audit?cli=true"));
    await waitFor(() => expect(entries()).toHaveLength(1));
    expect(entries()[0]).toMatch(/^Server CLI changed the role/);

    await user.selectOptions(screen.getByLabelText("Who acted"), "Admin Ann · aaaaaaa");
    await user.selectOptions(screen.getByLabelText("Action"), "Ban");
    await user.type(screen.getByLabelText("Acted on (RealChat ID)"), " abcdefg ");
    await user.type(screen.getByLabelText("From"), "2026-12-01");
    await user.type(screen.getByLabelText("To"), "2026-12-04");
    await user.click(screen.getByLabelText(/Show views too/));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const query =
      "/api/moderation/audit?actor=5&action=account_banned&target=abcdefg&from_day=2026-12-01&to_day=2026-12-04&views=true";
    await waitFor(() => expect(calls.at(-1)?.path).toBe(query));
    await waitFor(() => expect(entries()).toHaveLength(1));
    expect(entries()[0]).toMatch(/^Admin Ann · aaaaaaa banned Moon Child/);

    await user.click(within(screen.getByRole("list", { name: "Entries" })).getByRole("button", { name: /banned/ }));
    await screen.findByRole("article", { name: "Account 42" });
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    // Every filter is as it was, and the same query is loaded again.
    expect((await screen.findByLabelText<HTMLSelectElement>("Who acted")).value).toBe("5");
    expect(screen.getByLabelText<HTMLSelectElement>("Action").value).toBe("account_banned");
    expect(screen.getByLabelText<HTMLInputElement>("Acted on (RealChat ID)").value).toBe(" abcdefg ");
    expect(screen.getByLabelText<HTMLInputElement>("From").value).toBe("2026-12-01");
    expect(screen.getByLabelText<HTMLInputElement>("To").value).toBe("2026-12-04");
    expect(screen.getByLabelText<HTMLInputElement>(/Show views too/).checked).toBe(true);
    await waitFor(() => expect(calls.filter((call) => call.path === query)).toHaveLength(2));
  });
});

describe("the app shell", () => {
  // Made 1, 2, 3… hours (plus a minute) before the test starts, so their ages don't
  // depend on how long the test takes.
  const many = (count: number): QueueItem[] => {
    const start = Date.now();
    return Array.from({ length: count }, (_, index) => ({
      ...SPAM_REPORT,
      id: 100 + index,
      urgent: index === 0,
      reported_nickname: `Person ${index}`,
      created_at: new Date(start - (index + 1) * 3_600_000 - 60_000).toISOString(),
    }));
  };

  it("opens on Home with what needs attention", async () => {
    const five = many(5);
    serve((path, init) =>
      path === "/api/moderation/reports" ? { status: 200, body: five } : defaultHandler(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    const hero = await screen.findByLabelText("Open reports now");
    expect(hero.textContent).toBe("5open reports1 urgentOldest waiting 5 hReview now");
    const attention = screen.getByRole("region", { name: "Needs attention" });
    // The first three, urgent first as the queue lists them, and a way to the rest.
    expect(within(attention).getAllByRole("listitem")).toHaveLength(3);
    expect(within(attention).getAllByRole("listitem")[0]?.textContent).toBe(
      "Urgent Spam or scamProfile · Person 01 h",
    );
    await user.click(within(attention).getByRole("button", { name: "See all 5 reports" }));
    expect(await screen.findByRole("region", { name: "Open reports" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reports" }).getAttribute("aria-current")).toBe("page");
    expect(window.Telegram?.WebApp?.HapticFeedback?.selectionChanged).toHaveBeenCalled();
  });

  it("opens a report from Home, and back returns to Home", async () => {
    serve(defaultHandler);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
    await screen.findByRole("article", { name: "Report 7" });
    expect(screen.getByRole("button", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect(await screen.findByRole("region", { name: "Home" })).toBeTruthy();
  });

  it("gives admins the admin sections, on Home and under More", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    const admin = await screen.findByRole("region", { name: "Admin" });
    expect(within(admin).getAllByRole("button").map((tile) => tile.getAttribute("aria-label"))).toEqual([
      "Users",
      "Analytics",
      "Settings",
      "Audit log",
    ]);
    await user.click(screen.getByRole("button", { name: "More" }));
    const more = await screen.findByRole("region", { name: "More" });
    await user.click(within(more).getByRole("button", { name: /^Analytics/ }));
    expect(await screen.findByRole("region", { name: "Analytics" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-current")).toBe("page");
  });

  it("gives moderators no admin sections", async () => {
    serve(defaultHandler);
    render(<App />);
    await screen.findByRole("region", { name: "Needs attention" });
    expect(screen.queryByRole("region", { name: "Admin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    expect(
      within(screen.getByRole("navigation", { name: "Sections" }))
        .getAllByRole("button")
        .map((tab) => tab.textContent),
    ).toEqual(["Home", "Reports", "Lookup"]);
  });

  it("says when there may be more than the queue returns", async () => {
    const full = many(QUEUE_LIMIT);
    serve((path, init) =>
      path === "/api/moderation/reports" ? { status: 200, body: full } : defaultHandler(path, init),
    );
    render(<App />);
    const hero = await screen.findByLabelText("Open reports now");
    expect(hero.textContent).toMatch(/^100\+open reports/);
    expect(screen.getByRole("button", { name: "See all 100+ reports" })).toBeTruthy();
  });

  it("keeps wait times current while Home stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const one = many(1);
      serve((path, init) =>
        path === "/api/moderation/reports" ? { status: 200, body: one } : defaultHandler(path, init),
      );
      render(<App />);
      const hero = await screen.findByLabelText("Open reports now");
      expect(hero.textContent).toMatch(/Oldest waiting 1 h/);
      await act(async () => {
        vi.advanceTimersByTime(60 * 60_000);
      });
      expect(hero.textContent).toMatch(/Oldest waiting 2 h/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ticks on every move between screens", async () => {
    serve(defaultHandler);
    const user = userEvent.setup();
    render(<App />);
    const tick = vi.mocked(window.Telegram?.WebApp?.HapticFeedback?.selectionChanged ?? vi.fn());
    await user.click(await screen.findByRole("button", { name: "Reports" }));
    const afterTab = tick.mock.calls.length;
    await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
    await screen.findByRole("article", { name: "Report 7" });
    expect(tick.mock.calls.length).toBe(afterTab + 1);
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect(tick.mock.calls.length).toBe(afterTab + 2);
  });

  it("describes each admin tile with its own detail", async () => {
    serve(analyticsHandler("admin"));
    render(<App />);
    const admin = await screen.findByRole("region", { name: "Admin" });
    const tiles = within(admin).getAllByRole("button");
    const ids = tiles.map((tile) => tile.getAttribute("aria-describedby"));
    expect(new Set(ids).size).toBe(tiles.length);
    expect(tiles.map((tile) => document.getElementById(tile.getAttribute("aria-describedby") ?? "")?.textContent)).toEqual([
      "Browse and filter accounts",
      "Growth, moderation, revenue",
      "Prices, limits, retention",
      "Every admin action",
    ]);
  });

  it("follows Telegram's light and dark mode", () => {
    const listeners: (() => void)[] = [];
    const app = window.Telegram?.WebApp;
    if (!app) throw new Error("no Telegram object");
    app.colorScheme = "dark";
    app.onEvent = vi.fn((_event: "themeChanged", callback: () => void) => {
      listeners.push(callback);
    });
    followTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
    app.colorScheme = "light";
    listeners.forEach((listener) => listener());
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});

describe("age", () => {
  it("says how long ago in one short unit", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(
      ["2026-12-07T11:48:00Z", "2026-12-07T07:00:00Z", "2026-12-05T11:00:00Z"].map((at) => age(at, now)),
    ).toEqual(["12 min", "5 h", "2 d"]);
  });
});

describe("toasts", () => {
  it("shows an outcome above the bar, with a success haptic, then fades", async () => {
    serve(defaultHandler);
    const user = await openReport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await user.click(screen.getByRole("button", { name: "Close, no action" }));
      const shown = await screen.findByText("Report closed with no action.");
      expect(shown.getAttribute("role")).toBe("status");
      expect(shown.className).toBe("toast");
      expect(window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred).toHaveBeenCalledWith("success");
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS);
      });
      expect(screen.queryByText("Report closed with no action.")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a failure that leaves a screen as an alert toast", async () => {
    serve((path, init) =>
      path === "/api/moderation/reports/7" ? { status: 404, body: { error: "not_found" } } : defaultHandler(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /Appears under 18/ }));
    const toast = await screen.findByText("That wasn't found.");
    expect(toast.className).toBe("toast error");
    expect(toast.getAttribute("role")).toBe("alert");
    expect(window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred).toHaveBeenCalledWith("error");
  });
});

describe("people", () => {
  it("shows each status as a chip, and a deleted account plainly", async () => {
    serve((path, init) =>
      path === "/api/moderation/reports/7"
        ? {
            status: 200,
            body: {
              ...REVIEW,
              reported: { ...REVIEW.reported, status: "suspended" },
              record: {
                ...REVIEW.record,
                actions: [
                  ...REVIEW.record.actions,
                  { kind: "ban", rule: "threats", days: null, ends_at: null, created_at: "2026-11-20T12:00:00Z" },
                ],
              },
              reporter: { ...REVIEW.reporter, deleted: true, nickname: null, public_id: null, status: "deleted" },
            },
          }
        : defaultHandler(path, init),
    );
    await openReport();
    const reported = screen.getByRole("region", { name: "Reported" });
    expect(within(reported).getByText("Suspended").className).toBe("chip warn");
    const reporter = screen.getByRole("region", { name: "Reporter" });
    expect(within(reporter).getByText("Deleted account")).toBeTruthy();
    // Suspensions and bans are counted together.
    const figures = within(screen.getByRole("region", { name: "Record" })).getByRole("list", { name: "Figures" });
    expect(within(figures).getAllByRole("listitem")[1]?.textContent).toBe("2Suspensions and bans");
  });
});

describe("step 2 review fixes", () => {
  it("restarts the toast for the same outcome twice", async () => {
    serve(defaultHandler);
    const user = await openReport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const chat = screen.getByRole("region", { name: "Chat" });
      const send = () => user.click(within(chat).getByRole("button", { name: /View in Telegram/ }));
      await send();
      await screen.findByText(/queued for deletion/);
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS - 1000);
      });
      await send();
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS - 1000);
      });
      // Still there: the second send started its own four seconds, and ticked again.
      expect(screen.getByText(/queued for deletion/)).toBeTruthy();
      expect(
        vi.mocked(window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred ?? vi.fn()).mock.calls.filter(
          ([type]) => type === "success",
        ),
      ).toHaveLength(2);
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByText(/queued for deletion/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a repeat in full even if the last one was fading", async () => {
    serve(defaultHandler);
    const user = await openReport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const chat = screen.getByRole("region", { name: "Chat" });
      const send = () => user.click(within(chat).getByRole("button", { name: /View in Telegram/ }));
      await send();
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS - 100);
      });
      expect((await screen.findByText(/queued for deletion/)).className).toBe("toast leaving");
      await send();
      await waitFor(() => expect(screen.getByText(/queued for deletion/).className).toBe("toast"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the same account outcome in full again", async () => {
    serve(lookupHandler("moderator"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Lookup" }));
    await user.type(screen.getByLabelText(/RealChat ID/), "abcdefg");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByRole("article", { name: "Account 42" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const warn = async () => {
        await user.click(await screen.findByRole("button", { name: "Warn" }));
        await user.selectOptions(screen.getByLabelText("Rule broken"), "spam");
        await user.click(screen.getByRole("button", { name: "Send warning" }));
      };
      await warn();
      const first = await screen.findByText("Warning recorded; they'll be notified.");
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS - 100);
      });
      expect(first.className).toBe("toast leaving");
      await warn();
      await waitFor(() =>
        expect(screen.getByText("Warning recorded; they'll be notified.").className).toBe("toast"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("fades a toast out before removing it", async () => {
    serve(defaultHandler);
    const user = await openReport();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await user.click(screen.getByRole("button", { name: "Close, no action" }));
      const toast = await screen.findByText("Report closed with no action.");
      await act(async () => {
        vi.advanceTimersByTime(TOAST_MS - 100);
      });
      expect(toast.className).toBe("toast leaving");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears an outcome when going back", async () => {
    serve(lookupHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Lookup" }));
    await user.type(screen.getByLabelText(/RealChat ID/), "abcdefg");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByRole("article", { name: "Account 42" });
    const received = screen.getByRole("region", { name: "Reports received" });
    await user.click(within(received).getByRole("button", { name: /Appears under 18/ }));
    await screen.findByRole("article", { name: "Report 7" });
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    await screen.findByRole("article", { name: "Account 42" });
    expect(screen.getByText("Report closed with no action.")).toBeTruthy();
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    expect(screen.queryByText("Report closed with no action.")).toBeNull();
  });

  it("announces an action being sent", async () => {
    let release: () => void = () => undefined;
    serve(defaultHandler);
    const respond = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/action")) await new Promise<void>((resolve) => (release = resolve));
      return respond ? respond(input, init) : new Response("{}");
    });
    const user = await openReport();
    await user.click(screen.getByRole("button", { name: "Close, no action" }));
    const sending = await screen.findByText("Sending…");
    expect(sending.getAttribute("role")).toBe("status");
    await act(async () => release());
  });

  it("says when the queue is full, and keeps its ages current", async () => {
    const start = Date.now();
    const full: QueueItem[] = Array.from({ length: QUEUE_LIMIT }, (_, index) => ({
      ...SPAM_REPORT,
      id: 200 + index,
      created_at: new Date(start - 3_600_000 - 60_000).toISOString(),
    }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve((path, init) => (path === "/api/moderation/reports" ? { status: 200, body: full } : defaultHandler(path, init)));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<App />);
      await user.click(await screen.findByRole("button", { name: "Reports" }));
      const queue = await screen.findByRole("region", { name: "Open reports" });
      await within(queue).findAllByRole("listitem");
      expect(within(queue).getByRole("heading").textContent).toBe("Open reports · 100+");
      expect(within(queue).getAllByRole("listitem")[0]?.textContent).toMatch(/1 h$/);
      await act(async () => {
        vi.advanceTimersByTime(60 * 60_000);
      });
      expect(within(queue).getAllByRole("listitem")[0]?.textContent).toMatch(/2 h$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("separates the Open chip from the reason for screen readers", async () => {
    serve(lookupHandler("moderator"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Lookup" }));
    await user.type(screen.getByLabelText(/RealChat ID/), "abcdefg");
    await user.click(screen.getByRole("button", { name: "Search" }));
    const received = await screen.findByRole("region", { name: "Reports received" });
    expect(within(received).getByRole("button").textContent).toMatch(/^Open Appears under 18/);
  });
});

describe("step 3 design", () => {
  it("shows a user's VIP, status, and role as chips, and counts the filters set", async () => {
    serve((path, init) =>
      path.startsWith("/api/moderation/users?")
        ? {
            status: 200,
            body: {
              rows: [{ ...USER_ROW, status: "banned", role: "moderator" }],
              total: 1,
              page: 0,
              page_size: 50,
            },
          }
        : usersHandler(1)(path, init),
    );
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Users" }));
    const row = await screen.findByRole("button", { name: /Moon Child/ });
    expect(within(row).getByText("VIP").className).toBe("chip accent");
    expect(within(row).getByText("Banned").className).toBe("chip danger");
    expect(within(row).getByText("moderator").className).toBe("chip");
    expect(screen.getByText("1 user").className).toBe("chip accent");

    const filters = screen.getByText("Filters").closest("details");
    if (!filters) throw new Error("no filters card");
    expect(within(filters).queryByText(/ on$/)).toBeNull();
    await user.selectOptions(screen.getByLabelText("VIP"), "true");
    await user.type(screen.getByLabelText("Country (2-letter code)"), "IN");
    expect(within(filters).getByText("2 on")).toBeTruthy();
    // Search and sorting aren't filters.
    await user.type(screen.getByLabelText("Search by RealChat ID or nickname"), "moon");
    expect(within(filters).getByText("2 on")).toBeTruthy();
  });

  it("shows a setting's current value large, with its default and range", async () => {
    const user = await openSettings();
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    const card = await screen.findByLabelText("Current value");
    expect(card.textContent).toBe("Now5 coinsDefault 2 coins · from 1 to 1,000 · charged only on a match");
  });

  it("marks each audit entry's kind with its own icon", async () => {
    serve(auditHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Audit log" }));
    const list = await screen.findByRole("list", { name: "Entries" });
    await within(list).findByText(/banned/);
    const kinds = within(list)
      .getAllByRole("listitem")
      .map((item) => item.querySelector(".icon-box")?.className);
    // A ban, a setting change, and a role change.
    expect(kinds).toEqual(["icon-box danger", "icon-box change", "icon-box change"]);
  });

  it("counts the audit filters set, the views switch included", async () => {
    serve(auditHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Audit log" }));
    await screen.findByRole("list", { name: "Entries" });
    const filters = screen.getByText("Filters").closest("details");
    if (!filters) throw new Error("no filters card");
    await user.selectOptions(screen.getByLabelText("Action"), "Ban");
    await user.click(screen.getByLabelText(/Show views too/));
    expect(within(filters).getByText("2 on")).toBeTruthy();
  });
});

describe("step 3 accessibility", () => {
  it("nests the settings groups under the Settings heading", async () => {
    await openSettings();
    const settings = screen.getByRole("region", { name: "Settings" });
    expect(within(settings).getByRole("heading", { level: 2 }).textContent).toBe("Settings");
    expect(within(settings).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "Matching",
      "Coins & rewards",
      "Paid features",
    ]);
  });

  it("names the current value card, and lets the keyboard reach the On/Off choice", async () => {
    const user = await openSettings();
    await user.click(within(screen.getByRole("region", { name: "Paid features" })).getByRole("button"));
    expect(await screen.findByRole("group", { name: "Current value" })).toBeTruthy();
    const back = vi.mocked(window.Telegram?.WebApp?.BackButton?.onClick ?? vi.fn()).mock.calls.at(-1)?.[0];
    act(() => back?.());
    await user.click(within(await screen.findByRole("region", { name: "Coins & rewards" })).getByRole("button"));
    const on = await screen.findByLabelText("On");
    on.focus();
    expect(document.activeElement).toBe(on);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByLabelText("Off"));
  });
});

describe("step 4 design", () => {
  it("draws charts in the light or dark palette, and redraws when the mode changes", async () => {
    document.documentElement.dataset.theme = "light";
    expect(COLORS.primary).toBe("#5b4ee8");
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    const chart = await screen.findByRole("region", { name: "Active users" });
    expect(chart.dataset.palette).toBe("light");
    // Telegram switches to dark while the chart is on screen.
    act(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await waitFor(() => expect(chart.dataset.palette).toBe("dark"));
    expect(COLORS.primary).toBe("#8f86ff");
    delete document.documentElement.dataset.theme;
  });

  it("keeps one heading outline on every dashboard", async () => {
    serve(analyticsHandler("admin"));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Analytics" }));
    for (const [dashboard, figures] of [
      ["Growth", "Now"],
      ["Moderation", "Now"],
      ["Revenue", "All time"],
      ["Economy & matching", "Coins now"],
      ["Users & engagement", "Funnel"],
    ] as const) {
      await user.click(screen.getByRole("button", { name: dashboard }));
      await screen.findByRole("list", { name: figures });
      const analytics = screen.getByRole("region", { name: "Analytics" });
      const levels = within(analytics)
        .getAllByRole("heading")
        .map((heading) => Number(heading.tagName.slice(1)));
      // Analytics alone at the top; then no level skipped on the way down.
      expect(levels[0]).toBe(2);
      expect(levels.filter((level) => level === 2)).toHaveLength(1);
      expect(levels.every((level, index) => index === 0 || level <= (levels[index - 1] ?? 2) + 1)).toBe(true);
      expect(levels).toContain(4); // the charts
    }
  });
});
