import type { Metadata } from "next";
import Link from "next/link";
import Chat from "../components/Chat";

export const metadata: Metadata = {
  title: "Campaign assistant · Direct-mail",
  description: "Ask questions about direct-mail performance; answers use the dashboard's metric definitions via read-only tools.",
};

export default function AssistantPage() {
  return (
    <>
      <header className="appbar">
        <div className="mx-auto flex max-w-[1560px] flex-wrap items-center justify-between gap-4 px-5 py-3">
          <div>
            <h1 className="text-xl font-semibold leading-tight">Campaign Assistant</h1>
            <p className="text-xs opacity-70">Same metrics as the dashboard · every number traced to a read-only query</p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <Link className="appbar-pill appbar-cta" href="/">← Dashboard</Link>
          </div>
        </div>
      </header>
      <Chat />
    </>
  );
}
