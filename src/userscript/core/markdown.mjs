import { SKIP } from "./dom.mjs";

// 只读取最终回复的正文。代码块使用原始代码，去掉 Gemini 的工具按钮与引用角标。
export function markdownOf(body) {
  const render = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.nodeValue.replace(/\s+/g, " ");
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches(SKIP)) return "";
    const children = () => [...node.childNodes].map(render).join("");
    switch (node.localName) {
      case "code-block":
        return [...node.querySelectorAll("pre")].map(render).join("");
      case "pre": {
        const code = node.querySelector("code") ?? node;
        const text = code.textContent.replace(/\n$/, "");
        const fence = "`".repeat(
          Math.max(3, ...(text.match(/`+/g) ?? []).map((s) => s.length + 1)),
        );
        const lang =
          node
            .closest("code-block")
            ?.querySelector(".code-block-decoration")
            ?.firstElementChild?.textContent.trim() ?? "";
        return `\n\n${fence}${/^[\w+#.-]{1,30}$/.test(lang) ? lang.toLowerCase() : ""}\n${text}\n${fence}\n\n`;
      }
      case "code": {
        const text = node.textContent;
        const fence = "`".repeat(
          Math.max(1, ...(text.match(/`+/g) ?? []).map((s) => s.length + 1)),
        );
        const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
        return `${fence}${pad}${text}${pad}${fence}`;
      }
      case "a": {
        const text = children() || node.textContent;
        return /^https?:$/.test(node.protocol)
          ? `[${text}](${node.href.replaceAll("(", "%28").replaceAll(")", "%29")})`
          : text;
      }
      case "strong":
      case "b":
        return `**${children().trim()}**`;
      case "em":
      case "i":
        return `*${children().trim()}*`;
      case "br":
        return "\n";
      case "hr":
        return "\n\n---\n\n";
      case "ul":
      case "ol": {
        const ordered = node.localName === "ol";
        const lines = [...node.children]
          .filter((item) => item.localName === "li")
          .map((item, i) => {
            const prefix = ordered ? `${node.start + i}. ` : "- ";
            return (
              prefix +
              render(item)
                .trim()
                .replaceAll("\n", "\n" + " ".repeat(prefix.length))
            );
          });
        return "\n\n" + lines.join("\n") + "\n\n";
      }
      case "blockquote":
        return (
          "\n\n" +
          children()
            .trim()
            .split("\n")
            .map((line) => "> " + line)
            .join("\n") +
          "\n\n"
        );
      case "table": {
        const rows = [...node.rows].map((row) =>
          [...row.cells].map((cell) =>
            render(cell)
              .trim()
              .replaceAll("|", "\\|")
              .replace(/\s*\n\s*/g, " "),
          ),
        );
        if (!rows.length) return "";
        const width = Math.max(...rows.map((row) => row.length));
        rows.splice(1, 0, Array(width).fill("---"));
        return (
          "\n\n" +
          rows
            .map(
              (row) =>
                "| " + Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ") + " |",
            )
            .join("\n") +
          "\n\n"
        );
      }
      case "div":
      case "p":
      case "section":
        return "\n\n" + children().trim() + "\n\n";
      default: {
        const heading = /^h([1-6])$/.exec(node.localName);
        return heading
          ? "\n\n" + "#".repeat(Number(heading[1])) + " " + children().trim() + "\n\n"
          : children();
      }
    }
  };
  // 合并 HTML 块产生的空行时保留代码块中的原始空行。
  return render(body)
    .split(/(\n`{3,}[^\n]*\n[\s\S]*?\n`{3,}(?=\n|$))/)
    .map((part, i) => (i % 2 ? part : part.replace(/\n{3,}/g, "\n\n")))
    .join("")
    .trim();
}
