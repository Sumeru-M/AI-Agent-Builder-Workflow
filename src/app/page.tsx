import Link from "next/link";
import { redirect } from "next/navigation";
import { createNhostServerClient } from "@/lib/nhost/server";

export default async function Home() {
  const nhost = await createNhostServerClient();
  if (nhost.getUserSession()) redirect("/workflows");

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center gap-8 px-6 py-16">
      <div>
        <h1 className="text-4xl font-semibold tracking-tight">AI Agent Workflow Builder</h1>
        <p className="mt-4 text-lg text-slate-600 dark:text-slate-400">
          Chain LLM calls, HTTP requests, conditional branches and approval gates into
          workflows scoped to your organization.
        </p>
      </div>

      <div className="flex gap-3">
        <Link
          href="/signin"
          className="rounded-lg bg-slate-900 px-5 py-2.5 font-medium text-white transition hover:bg-slate-700 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
        >
          Sign in
        </Link>
        <Link
          href="/signup"
          className="rounded-lg border border-slate-300 px-5 py-2.5 font-medium transition hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-900"
        >
          Create an account
        </Link>
      </div>
    </main>
  );
}
