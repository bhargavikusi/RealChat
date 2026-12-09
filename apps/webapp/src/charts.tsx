import { useSyncExternalStore } from "react";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

// Chart colours for light and dark (D-073): the brand indigo first, then hues that
// also differ in lightness, so series stay apart without relying on hue alone. Charts
// draw in SVG attributes, which can't read the page's CSS colours, so they live here.
const LIGHT = {
  primary: "#5b4ee8",
  second: "#0f8b8d",
  third: "#c77700",
  fourth: "#c2337a",
  fifth: "#c8243f",
  sixth: "#5f6b7a",
  grid: "#ebe9f3",
  axis: "#5f5b70",
  surface: "#ffffff",
  text: "#15131f",
};
const DARK: typeof LIGHT = {
  primary: "#8f86ff",
  second: "#3cc7c9",
  third: "#ffb547",
  fourth: "#ff7ab6",
  fifth: "#ff6b81",
  sixth: "#a9b4c2",
  grid: "#2a2735",
  axis: "#a9a4bd",
  surface: "#1a1824",
  text: "#f3f1fa",
};

/** Whether the page is in dark mode: Telegram's, or the system's outside Telegram. */
function isDark(): boolean {
  const theme = document.documentElement.dataset.theme;
  if (theme) return theme === "dark";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

/** Re-render when the mode changes: Telegram's (`data-theme`) or, outside Telegram,
 * the system's. */
function subscribeToMode(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  media?.addEventListener?.("change", onChange);
  return () => {
    observer.disconnect();
    media?.removeEventListener?.("change", onChange);
  };
}

/** Whether the page is in dark mode now, updating the component when it changes. */
export function useDarkMode(): boolean {
  return useSyncExternalStore(subscribeToMode, isDark);
}

/** A colour from either palette, as the same colour in the current one; any other
 * colour as it is. A dashboard picks its series colours when it draws, so a chart
 * mounted before a mode change still draws in the new mode. */
function inPalette(color: string, palette: typeof LIGHT): string {
  for (const source of [LIGHT, DARK]) {
    const key = (Object.keys(source) as (keyof typeof LIGHT)[]).find((name) => source[name] === color);
    if (key) return palette[key];
  }
  return color;
}

/** The chart colours for the current mode, read each time a chart draws. */
export const COLORS = Object.defineProperties(
  {},
  Object.fromEntries(
    (Object.keys(LIGHT) as (keyof typeof LIGHT)[]).map((key) => [
      key,
      { enumerable: true, get: () => (isDark() ? DARK : LIGHT)[key] },
    ]),
  ),
) as typeof LIGHT;

/** A length of time, roughly: "45 s", "12 min", "3 h 20 min", "2 d 4 h". */
export function duration(seconds: number): string {
  if (Math.round(seconds) < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** `part` as a share of `whole`, or a dash when there is nothing to divide by. */
export function percent(part: number, whole: number): string {
  if (whole === 0) return "—";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

/** One bucket of a chart: its first India day, and its numbers by key. A number left
 * undefined has no value that day: a line shows a gap, and the table a dash. */
export type Row = { start: string; [key: string]: number | string | undefined };

export interface Series {
  key: string;
  label: string;
  color: string;
}

function label(start: string, weekly: boolean): string {
  const day = new Date(`${start}T00:00:00`);
  const text = day.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return weekly ? `Week of ${text}` : text;
}

/** Says what the charts under it cover, apart from the totals above them. */
export function PeriodNote({ weekly }: { weekly: boolean }) {
  return (
    <>
      <h3 className="over-time">Over time</h3>
      <p className="hint">The charts below are by {weekly ? "week" : "day"} in the selected period.</p>
    </>
  );
}

/** A chart with a "Show data" table under it, for screen readers and exact numbers.
 * Bars are stacked when there is more than one series. */
export function Chart({
  title,
  data,
  series,
  weekly,
  bars = false,
}: {
  title: string;
  data: Row[];
  series: Series[];
  weekly: boolean;
  bars?: boolean;
}) {
  const dark = useDarkMode();
  const palette = dark ? DARK : LIGHT;
  const rows: Row[] = data.map((bucket) => ({ ...bucket, label: label(bucket.start, weekly) }));
  const axes = (
    <>
      <CartesianGrid vertical={false} stroke={palette.grid} />
      <XAxis
        dataKey="label"
        fontSize={11}
        minTickGap={16}
        tick={{ fill: palette.axis }}
        axisLine={false}
        tickLine={false}
      />
      <YAxis
        allowDecimals={false}
        fontSize={11}
        width={40}
        tick={{ fill: palette.axis }}
        axisLine={false}
        tickLine={false}
      />
      <Tooltip
        cursor={{ fill: palette.grid }}
        contentStyle={{
          background: palette.surface,
          border: `1px solid ${palette.grid}`,
          borderRadius: 12,
          color: palette.text,
          fontSize: 12,
        }}
      />
      {series.length > 1 && <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />}
    </>
  );
  return (
    <section className="chart" aria-label={title} data-palette={dark ? "dark" : "light"}>
      <h4>{title}</h4>
      <div aria-hidden="true">
        <ResponsiveContainer width="100%" height={220}>
          {bars ? (
            <BarChart data={rows}>
              {axes}
              {series.map((item, index) => (
                <Bar
                  key={item.key}
                  dataKey={item.key}
                  name={item.label}
                  fill={inPalette(item.color, palette)}
                  stackId="all"
                  // Rounded only on top of the stack.
                  radius={index === series.length - 1 ? [6, 6, 0, 0] : 0}
                  isAnimationActive={false}
                />
              ))}
            </BarChart>
          ) : (
            <LineChart data={rows}>
              {axes}
              {series.map((item) => (
                <Line
                  key={item.key}
                  type="monotone"
                  dataKey={item.key}
                  name={item.label}
                  stroke={inPalette(item.color, palette)}
                  strokeWidth={2.5}
                  dot={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          )}
        </ResponsiveContainer>
      </div>
      <details>
        <summary>Show data</summary>
        <table className="data">
          <thead>
            <tr>
              <th scope="col">{weekly ? "Week" : "Day"}</th>
              {series.map((item) => (
                <th key={item.key} scope="col">
                  {item.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.start}>
                <th scope="row">{row.label}</th>
                {series.map((item) => (
                  <td key={item.key}>{row[item.key] ?? "—"}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
