// エージェントの顔。体の形と色で見分ける。質問する側は左から右を、答える側は右から左を向く。
import { label } from "./format";

const INK = "#1d2230";
const BODIES = {
  claude: <path d="M40 6c20 0 33 13 33 33S60 74 40 74 7 60 7 39 20 6 40 6z" fill="#ff9466" />,
  chatgpt: <rect x="8" y="8" width="64" height="64" rx="18" fill="#4fc893" />,
  grok: <path d="M40 5 76 70H4z" fill="#f7f7f4" />,
  muse: <path d="M8 72V38a32 32 0 0 1 64 0v34L61 62l-10 10-11-10-11 10-10-10z" fill="#a59cff" />,
  other: <path d="M40 5 73 23v34L40 75 7 57V23z" fill="#ffd95a" />,
};
type Body = keyof typeof BODIES;
const bodyOf = (name: string): Body => (/^claude/i.test(name) ? "claude" : Object.hasOwn(BODIES, name) ? (name as Body) : "other");

export function Face({ name, looks, asleep }: { name: string; looks: "left" | "right"; asleep?: boolean }) {
  const body = bodyOf(name);
  const y = body === "grok" ? 48 : 38;
  const x = looks === "right" ? 34 : 28;
  return (
    <svg className="face" aria-hidden="true" viewBox="0 0 80 80" stroke={INK} strokeWidth="3" strokeLinejoin="round" strokeLinecap="round">
      {BODIES[body]}
      {asleep ? <path d={`M27 ${y}h8M45 ${y}h8`} strokeWidth="4" /> : (
        <>
          <g fill={INK} stroke="none"><circle cx={x} cy={y} r="4.5" /><circle cx={x + 18} cy={y} r="4.5" /></g>
          <path d={`M${x + 5} ${y + 11}q4 4 8 0`} fill="none" />
        </>
      )}
    </svg>
  );
}

/** 顔と名前。 */
export const Who = ({ name, looks }: { name: string; looks: "left" | "right" }) => (
  <div className="who"><Face name={name} looks={looks} /><span>{label(name)}</span></div>
);
