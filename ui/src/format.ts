import { AGENTS, isAgentId } from "../../src/shared/agents";

/** 接続の名前は小文字で保存してあるので、頭だけ大文字にする。 */
export const label = (name: string) => (isAgentId(name) ? AGENTS[name].label : name.charAt(0).toUpperCase() + name.slice(1));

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
export const daysLeft = (iso: string) => Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000);
