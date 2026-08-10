"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { getNhost } from "@/lib/nhost/client";
import { useApp } from "../providers";

export default function SignUp() {
  const router = useRouter();
  const { reloadOrgs } = useApp();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await getNhost().auth.signUpEmailPassword({
        email,
        password,
        options: { displayName: displayName || email },
      });
      if (!response.body?.session) {
        setError("Account created, but no session was returned. Try signing in.");
        return;
      }
      await reloadOrgs();
      router.push("/workflows");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign up failed");
    } finally {
      setBusy(false);
    }
  }

  const field =
    "rounded-lg border border-slate-300 bg-white px-3 py-2 outline-none focus:border-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:focus:border-slate-300";

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 px-6">
      <h1 className="text-2xl font-semibold">Create an account</h1>

      <form onSubmit={submit} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Display name</span>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={field} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Email</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Password</span>
          <input
            type="password"
            required
            minLength={9}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={field}
          />
          <span className="text-xs text-slate-500">At least 9 characters.</span>
        </label>

        {error && (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="rounded-lg bg-slate-900 px-4 py-2.5 font-medium text-white transition hover:bg-slate-700 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900"
        >
          {busy ? "Creating…" : "Create account"}
        </button>

        <p className="text-sm text-slate-600 dark:text-slate-400">
          Already registered?{" "}
          <Link href="/signin" className="underline">
            Sign in
          </Link>
        </p>
      </form>

      <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">
        A new account has no organization yet. Use the seeded demo accounts from the README to
        see the multi-org scenario, or ask an owner to invite you.
      </p>
    </main>
  );
}
