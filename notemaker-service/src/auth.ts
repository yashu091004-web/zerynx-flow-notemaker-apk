// The app logs in with Supabase (same project as Zernyx Flow) and sends
// "Authorization: Bearer <access token>". We ask Supabase who that is.

import { createClient, isAuthRetryableFetchError, type SupabaseClient, type User } from "@supabase/supabase-js";
import type { NextFunction, Request, Response } from "express";

const url = process.env.SUPABASE_URL;
const anon = process.env.SUPABASE_ANON_KEY;
if (!url || !anon) throw new Error("SUPABASE_URL / SUPABASE_ANON_KEY missing");

const admin = createClient(url, anon, { auth: { persistSession: false } });

export type AuthedRequest = Request & { user?: User; token?: string };

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Login required" });

  const { data, error } = await admin.auth.getUser(token);
  if (error && isAuthRetryableFetchError(error)) {
    // Supabase could not be reached (network/DNS): not the user's session.
    console.error("auth: could not reach Supabase:", error.message);
    return res.status(503).json({ error: "Could not reach the login server, please try again" });
  }
  if (error || !data.user) return res.status(401).json({ error: "Session expired, please log in again" });

  req.user = data.user;
  req.token = token;
  next();
}

// A Supabase client that acts AS the logged-in user, so row-level security applies
// exactly like it does in the web app.
export function supabaseAsUser(token: string): SupabaseClient {
  return createClient(url!, anon!, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

export function displayName(user: User): string {
  const m = user.user_metadata || {};
  return m.full_name || m.name || user.email?.split("@")[0] || "the person who recorded it";
}
