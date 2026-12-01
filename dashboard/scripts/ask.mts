// CLI for the assistant: npm run ask -- "How did External lists do in July vs August?"
// Prints each tool call, its parameters and returned data, then the answer.
import { POST } from "../app/api/chat/route";
const input = process.argv.slice(2).join(" ") || "Total mailed and Net P/L for External lists?";
const res = await POST(new Request("http://local/api/chat", { method: "POST", body: JSON.stringify({ input }) }));
for (const line of (await res.text()).trim().split("\n")) {
  const e = JSON.parse(line);
  if (e.t === "text") process.stdout.write(e.d);
  else if (e.t === "tool_call") console.log(`\n▶ ${e.name} ${JSON.stringify(e.input)}`);
  else if (e.t === "tool_result") console.log(e.ok ? `  ← ${e.query}\n  ${JSON.stringify(e.result).slice(0, 600)}…` : `  ✖ ${e.error}`);
  else if (e.t === "notice" || e.t === "error") console.log(`\n[${e.t}] ${e.text}`);
  else if (e.t === "done") console.log(`\n\n(${e.usage.prompt_tokens} in / ${e.usage.completion_tokens} out tokens · ${e.keysUsed.join(", ")})`);
}
