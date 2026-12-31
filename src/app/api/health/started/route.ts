import { NextResponse } from "next/server";
import { GET as readiness } from "@/app/api/health/ready/route";

export const dynamic = "force-dynamic";

/** Whether this process was ready once. Kept for its lifetime. */
let wasReady = false;

/**
 * GET /api/health/started — startup probe, for a host with one health check.
 *
 * Answers as `/api/health/ready` does until that is 200 for the first time in
 * this process, and from then on 200 `{"status":"started"}` without touching
 * the database. So a build that can't serve is never switched to, and a
 * moment without the database, which every copy shares, doesn't take every
 * copy out of service at once: Railway keeps asking its one path after the
 * deploy too. Where a host tells the two apart (Kubernetes), use
 * `/api/health/ready` and `/api/health` instead.
 *
 * Unauthenticated and non-enumerating, like the other two.
 */
export async function GET() {
  if (!wasReady) {
    const answer = await readiness();
    if (!answer.ok) return answer;
    wasReady = true;
  }
  return NextResponse.json({ status: "started" }, { headers: { "cache-control": "no-store" } });
}
