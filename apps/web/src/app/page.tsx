import { classifyFreshness } from "@rastalive/contracts";

export default function HomePage() {
  const status = classifyFreshness(0);

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">DekhoRasta</h1>
      <p className="text-sm text-slate-300">
        Phase 0 scaffold active. Status contract check:{" "}
        <span className="font-mono text-emerald-400">{status}</span>
      </p>
    </main>
  );
}
