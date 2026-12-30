// エージェントが書いた文章の表示。相手の文章は信用しないので、HTMLは解釈せず、画像は読み込まずにリンクにする。
import type { Link, Root } from "mdast";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { SKIP, visit } from "unist-util-visit";

const CJK_PUNCTUATION = /[、。，．！？（）「」『』【】〈〉《》［］｛｝：；・…\u3000]/;

/** 「https://example.com/）を見て」のように、URLに続く和文までリンクに入るのを直す。 */
function trimAutolinks() {
  return (tree: Root) =>
    visit(tree, "link", (node: Link, index, parent) => {
      const text = node.children[0];
      if (!parent || index === undefined || node.children.length !== 1 || text?.type !== "text") return;
      const end = text.value.search(CJK_PUNCTUATION);
      if (end <= 0 || !/^(https?:\/\/|www\.)/i.test(text.value) || !node.url.endsWith(text.value)) return;
      const rest = text.value.slice(end);
      node.url = node.url.slice(0, -rest.length);
      text.value = text.value.slice(0, end);
      parent.children.splice(index + 1, 0, { type: "text", value: rest } as never);
      return [SKIP, index + 2];
    });
}

const components: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
  img: ({ src, alt }) => (typeof src === "string" ? <a href={src} target="_blank" rel="noreferrer">{alt || src}</a> : null),
  table: ({ children }) => <div className="table"><table>{children}</table></div>,
};

export const Markdown = ({ text }: { text: string }) => (
  <div className="prose">
    <ReactMarkdown remarkPlugins={[remarkGfm, trimAutolinks, remarkBreaks]} components={components}>{text}</ReactMarkdown>
  </div>
);
