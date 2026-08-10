import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AppProvider } from "./providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Agent Workflow Builder",
  description: "Chain AI agent steps into multi-tenant workflows",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900 antialiased dark:bg-slate-950 dark:text-slate-100">
        <AppProvider>{children}</AppProvider>
      </body>
    </html>
  );
}
