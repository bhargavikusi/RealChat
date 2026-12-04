import { Chart, COLORS, duration, percent, PeriodNote } from "./charts";

interface FirstDays {
  users: number;
  groups: Record<string, number>;
  average: number | null;
}

export interface Engagement {
  period: string;
  bucket_days: number;
  buckets: { start: string; chat_user_days: number; chat_seconds: number }[];
  funnel: { signed_up: number; onboarded: number; chatted: number; purchased: number };
  frequency: {
    measured_since: string | null;
    not_measured: number;
    first_7_days: FirstDays;
    first_30_days: FirstDays;
    returned: { days: number; users: number; returned: number }[];
  };
  habit: { days: number; average_daily: number | null; active: number };
  chat_time: {
    user_days: number;
    recorded_user_days: number;
    active_user_days: number;
    average_seconds: number | null;
    median_seconds: number | null;
    groups: Record<string, number>;
  };
  invites: { used: number; onboarded: number; rewarded: number; not_rewarded: number; coins_paid: number };
}

const MINUTE_GROUPS: [string, string][] = [
  ["under 10", "Under 10 min"],
  ["10-30", "10–30 min"],
  ["30-60", "30–60 min"],
  ["60-120", "1–2 h"],
  ["120+", "2 h or more"],
];

function day(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** A table of how many users fall in each group. */
function Groups({
  title,
  groups,
  label,
  counted,
}: {
  title: string;
  groups: [string, number][];
  label: string;
  counted: string;
}) {
  return (
    <table className="data" aria-label={title}>
      <thead>
        <tr>
          <th scope="col">{label}</th>
          <th scope="col">{counted}</th>
        </tr>
      </thead>
      <tbody>
        {groups.map(([name, count]) => (
          <tr key={name}>
            <th scope="row">{name}</th>
            <td>{count}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FirstDaysTable({ title, found, days }: { title: string; found: FirstDays; days: number }) {
  return (
    <section className="chart" aria-label={title}>
      <h4>{title}</h4>
      {found.users === 0 ? (
        <p className="hint">No measured sign-up in this period has had {days} days yet.</p>
      ) : (
        <>
          <p className="hint">
            {found.users} sign-ups, {found.average?.toFixed(1)} days on average.
          </p>
          <Groups
            title={`${title}, by days active`}
            label="Days active"
            counted="Users"
            groups={Object.entries(found.groups).map(([name, count]) => [name === "1" ? "1 day" : `${name} days`, count])}
          />
        </>
      )}
    </section>
  );
}

/** The funnel, how often and how long people use RealChat, and invites. Admins only
 * (D-072). Totals only: no individual is shown. */
export function EngagementDashboard({ data }: { data: Engagement }) {
  const weekly = data.bucket_days > 1;
  const { funnel, frequency, habit, invites } = data;
  const time = data.chat_time;
  const rows = data.buckets.map((bucket) => ({
    start: bucket.start,
    chatting: bucket.chat_user_days,
    // No one chatted: no average, so the line has a gap rather than a 0.
    minutes: bucket.chat_user_days ? Math.round(bucket.chat_seconds / bucket.chat_user_days / 60) : undefined,
  }));
  const steps: [string, number][] = [
    ["started the bot", funnel.signed_up],
    ["finished onboarding", funnel.onboarded],
    ["had a first chat", funnel.chatted],
    ["made a purchase", funnel.purchased],
  ];
  return (
    <>
      <h3>Funnel</h3>
      <p className="hint">Accounts that started the bot in this period and still exist, and how far they've got.</p>
      <ol className="figures" aria-label="Funnel">
        {steps.map(([step, count], index) => (
          <li key={step}>
            <strong>{count}</strong> {step}
            {index > 0 && ` (${percent(count, funnel.signed_up)})`}
          </li>
        ))}
      </ol>

      <h3>How often people come back</h3>
      {frequency.measured_since === null ? (
        <p className="hint">Days of use aren't recorded yet.</p>
      ) : (
        <>
          <p className="hint">
            Days of use are recorded from {day(frequency.measured_since)}.
            {frequency.not_measured > 0 &&
              ` ${frequency.not_measured} sign-ups in this period are from before then and aren't measured.`}
          </p>
          <ul className="figures" aria-label="Came back">
            {frequency.returned.map((found) => (
              <li key={found.days}>
                <strong>{found.users ? percent(found.returned, found.users) : "Not yet"}</strong> came back within{" "}
                {found.days === 1 ? "1 day" : `${found.days} days`}
                {found.users > 0 && ` (${found.returned} of ${found.users})`}
              </li>
            ))}
          </ul>
          <FirstDaysTable title="Days active in the first 7 days" found={frequency.first_7_days} days={7} />
          <FirstDaysTable title="Days active in the first 30 days" found={frequency.first_30_days} days={30} />
        </>
      )}
      {habit.average_daily !== null && (
        <ul className="figures" aria-label="Daily habit">
          <li>
            <strong>{habit.average_daily.toFixed(1)}</strong> active on an average day, of {habit.active} active in the
            last {habit.days} days ({percent(habit.average_daily, habit.active)})
          </li>
        </ul>
      )}

      <h3>Time in chats</h3>
      <p className="hint">
        Time spent chatting in RealChat, from the start of each chat to its end, on the days people chatted. Telegram
        doesn't tell bots how long anyone has the app open.
      </p>
      <ul className="figures" aria-label="Time in chats in the period">
        <li>
          <strong>{time.average_seconds === null ? "—" : duration(time.average_seconds)}</strong> average a day (median{" "}
          {time.median_seconds === null ? "—" : duration(time.median_seconds)})
        </li>
        <li>
          <strong>{percent(time.recorded_user_days, time.active_user_days)}</strong> of active days included a chat (
          {time.recorded_user_days} of {time.active_user_days})
        </li>
      </ul>
      <Groups
        title="Days by time in chats"
        label="Time in chats that day"
        counted="Person-days"
        groups={MINUTE_GROUPS.map(([key, label]) => [label, time.groups[key] ?? 0])}
      />
      <PeriodNote weekly={weekly} />
      <Chart
        title="Average minutes in chats"
        data={rows}
        weekly={weekly}
        series={[{ key: "minutes", label: "Minutes per person a day", color: COLORS.primary }]}
      />
      <Chart
        title="People chatting"
        data={rows}
        weekly={weekly}
        bars
        series={[{ key: "chatting", label: weekly ? "Person-days" : "People", color: COLORS.second }]}
      />

      <h3>Invites</h3>
      <ul className="figures" aria-label="Invites in the period">
        <li>
          <strong>{invites.used}</strong> invite links used
        </li>
        <li>
          <strong>{invites.onboarded}</strong> of them finished onboarding
        </li>
        <li>
          <strong>{invites.rewarded}</strong> rewards paid ({invites.coins_paid} coins)
        </li>
        <li>
          <strong>{invites.not_rewarded}</strong> not rewarded
        </li>
      </ul>
    </>
  );
}
