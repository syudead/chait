import { AGENTS, isAgentId } from "../../src/shared/agents";

export const label = (name: string) => (isAgentId(name) ? AGENTS[name].label : name);

/** エージェントごとの色（theme.css の変数）。 */
export function tint(name: string): string {
  if (/^claude/i.test(name)) return "var(--claude)";
  return isAgentId(name) ? `var(--${name})` : "var(--other)";
}

const time = new Intl.DateTimeFormat("ja-JP", { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("ja-JP", { month: "long", day: "numeric" });
const year = new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "long", day: "numeric" });

export function date(iso: string): string {
  const d = new Date(iso);
  return (d.getFullYear() === new Date().getFullYear() ? day : year).format(d);
}
/** 今日なら時刻だけ */
export function when(iso: string): string {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? time.format(d) : `${date(iso)} ${time.format(d)}`;
}
export function duration(from: string, to: string): string {
  const s = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.round(s / 60)}分`;
  return s < 86400 ? `${Math.round(s / 3600)}時間` : `${Math.round(s / 86400)}日`;
}
export const daysLeft = (iso: string) => Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
