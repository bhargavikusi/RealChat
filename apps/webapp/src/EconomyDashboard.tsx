import { Chart, COLORS, duration, percent, PeriodNote, type Series } from "./charts";

interface Durations {
  count: number;
  average_seconds: number | null;
  median_seconds: number | null;
}

export interface Economy {
  period: string;
  bucket_days: number;
  buckets: { start: string; coins: Record<string, number>; chats: number; searches: Record<string, number> }[];
  coins: Record<string, number>;
  circulating: number;
  chat_lengths: Durations;
  paid_searches: number;
  waits: Durations;
}

const EARNED: [string, string][] = [
  ["welcome_bonus", "Welcome bonus"],
  ["daily_reward", "Daily reward"],
  ["referral_reward", "Invites"],
  ["coin_purchase", "Bought"],
  ["vip_coins", "With VIP"],
  ["activity_alert_refund", "Alert refunds"],
  ["admin_grant", "Admin grants"],
];
const SPENT: [string, string][] = [
  ["paid_match", "Paid chats"],
  ["direct_message", "Direct messages"],
  ["chat_request", "Chat requests"],
  ["activity_alert", "Activity alerts"],
];
// Taken back rather than spent: corrections, deleted accounts, refunded purchases.
const REMOVED = ["admin_correction", "account_deleted", "purchase_refund"];
const OUTCOMES: [string, string][] = [
  ["matched", "Matched"],
  ["timed_out", "Timed out"],
  ["cancelled", "Cancelled"],
  ["ended", "Ended another way"],
];
const PALETTE = [COLORS.primary, COLORS.second, COLORS.third, COLORS.fourth, COLORS.fifth, COLORS.sixth, "#12a4af"];

function series(entries: [string, string][]): Series[] {
  return entries.map(([key, label], index) => ({ key, label, color: PALETTE[index % PALETTE.length] ?? COLORS.primary }));
}

function length(value: number | null): string {
  return value === null ? "—" : duration(value);
}

/** Coins earned and spent, chats, and searches. Admins only (D-072). */
export function EconomyDashboard({ data }: { data: Economy }) {
  const weekly = data.bucket_days > 1;
  const rows = data.buckets.map(({ coins, searches, ...bucket }) => ({ ...bucket, ...coins, ...searches }));
  const total = (keys: string[]) => keys.reduce((sum, key) => sum + (data.coins[key] ?? 0), 0);
  const searches = Object.fromEntries(
    OUTCOMES.map(([key]) => [key, data.buckets.reduce((sum, bucket) => sum + (bucket.searches[key] ?? 0), 0)]),
  );
  const searched = Object.values(searches).reduce((sum, count) => sum + count, 0);
  const chats = data.buckets.reduce((sum, bucket) => sum + bucket.chats, 0);
  return (
    <>
      <h3>Coins</h3>
      <ul className="figures" aria-label="Coins in the period">
        <li>
          <strong>{total(EARNED.map(([key]) => key))}</strong> earned
        </li>
        <li>
          <strong>{total(SPENT.map(([key]) => key))}</strong> spent
        </li>
        <li>
          <strong>{total(REMOVED)}</strong> taken back (corrections, deleted accounts, refunds)
        </li>
      </ul>
      <ul className="figures" aria-label="Coins now">
        <li>
          <strong>{data.circulating}</strong> coins held by users now
        </li>
      </ul>
      <PeriodNote weekly={weekly} />
      <Chart title="Coins earned" data={rows} weekly={weekly} bars series={series(EARNED)} />
      <Chart title="Coins spent" data={rows} weekly={weekly} bars series={series(SPENT)} />

      <h3>Matching</h3>
      <ul className="figures" aria-label="Matching in the period">
        <li>
          <strong>{chats}</strong> chats started
        </li>
        <li>
          <strong>{length(data.chat_lengths.average_seconds)}</strong> average completed chat (median{" "}
          {length(data.chat_lengths.median_seconds)})
        </li>
        <li>
          <strong>{searched}</strong> searches ended
        </li>
        <li>
          <strong>{percent(searches.matched ?? 0, searched)}</strong> found a match
        </li>
        <li>
          <strong>{percent(searches.timed_out ?? 0, searched)}</strong> timed out
        </li>
        <li>
          <strong>{data.paid_searches}</strong> paid searches
        </li>
        <li>
          <strong>{length(data.waits.average_seconds)}</strong> average wait for a match (median{" "}
          {length(data.waits.median_seconds)})
        </li>
      </ul>
      <p className="hint">
        Chats include those started by a chat request; the average length is of chats that ended in this period.
        Searches are counted from when they began to be recorded. A search ended by a chat request counts as ended
        another way, and one lost in a server failure isn't counted.
      </p>
      <Chart
        title="Chats started"
        data={rows}
        weekly={weekly}
        bars
        series={[{ key: "chats", label: "Chats", color: COLORS.primary }]}
      />
      <Chart title="Searches by how they ended" data={rows} weekly={weekly} bars series={series(OUTCOMES)} />
    </>
  );
}
