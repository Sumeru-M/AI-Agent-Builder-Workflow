/**
 * Route protection. In Next.js 16 this file replaces `middleware.ts`.
 *
 * This is a convenience redirect only — it is NOT a security boundary. All real
 * authorisation happens in Hasura row permissions and the Action handlers, both
 * of which are enforced server-side against a verified JWT. A user who bypasses
 * this proxy entirely still cannot read or change another org's data.
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { handleNhostProxy } from "@/lib/nhost/server";

const PUBLIC_ROUTES = ["/", "/signin", "/signup"];

export async function proxy(request: NextRequest) {
  const response = NextResponse.next();
  const path = request.nextUrl.pathname;

  // API routes authenticate themselves via the Hasura shared secret; running
  // session refresh for them would be pointless work.
  if (path.startsWith("/api/")) return response;

  // Belt and braces: handleNhostProxy already swallows refresh failures, but
  // anything unexpected here would break EVERY navigation rather than one
  // feature. Failing open is safe precisely because this is not the security
  // boundary — Hasura row permissions and the Action handlers are, and both are
  // enforced server-side against a verified JWT no matter what happens here.
  let session = null;
  try {
    session = await handleNhostProxy(request, response);
  } catch (error) {
    console.error("[proxy] unexpected failure, allowing the request through:", error);
    return response;
  }

  const isPublic = PUBLIC_ROUTES.includes(path);

  if (!session && !isPublic) {
    const url = new URL("/signin", request.url);
    url.searchParams.set("next", path);
    return NextResponse.redirect(url);
  }

  if (session && (path === "/signin" || path === "/signup")) {
    return NextResponse.redirect(new URL("/workflows", request.url));
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|public).*)"],
};
