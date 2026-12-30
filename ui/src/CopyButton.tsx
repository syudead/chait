import { useEffect, useState, type ReactNode } from "react";

export function CopyButton({ text, children }: { text: string; children: ReactNode }) {
  const [result, setResult] = useState<string | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2000);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <button className="link copy" onClick={() => navigator.clipboard.writeText(text).then(() => setResult("コピーしました"), () => setResult("コピーできませんでした"))}>
      <span aria-live="polite">{result ?? children}</span>
    </button>
  );
}
