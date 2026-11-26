"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
type Mode = "login" | "signup";

/** Shortest password we accept (also set in lib/auth.ts). */
const MIN_PASSWORD = 8;

type AuthError = { status: number; code?: string; message?: string };

/** Turns login errors (Better Auth codes) into simple, friendly English. */
function friendlyError(err: AuthError, mode: Mode) {
  const code = err.code ?? "";
  if (err.status === 429) return "Too many tries. Please wait a minute and try again.";
  if (err.status === 0) return "Cannot connect. Please check your internet.";
  if (code === "AUTH_NOT_CONFIGURED") return "Login is not set up on this server yet (BETTER_AUTH_URL / BETTER_AUTH_SECRET).";
  if (err.status === 503 || code === "DB_DOWN") return "We can't reach the database right now. Please try again in a minute.";
  if (code === "INVALID_EMAIL_OR_PASSWORD") return "Wrong email or password. Please try again.";
  if (code.startsWith("USER_ALREADY_EXISTS")) return "This email already has an account. Please log in.";
  if (code === "INVALID_EMAIL") return "This email address looks wrong. Please check it.";
  if (code === "PASSWORD_TOO_SHORT") return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (code === "PASSWORD_TOO_LONG") return "This password is too long (max 128 characters).";
  return mode === "login"
    ? "Sorry, we could not log you in. Please try again."
    : "Sorry, we could not create your account. Please try again.";
}

/** Calls a Better Auth route (/api/auth/...). The server sets the httpOnly login cookie. */
async function callAuth(path: string, body: object): Promise<AuthError | null> {
  let res: Response;
  try {
    res = await fetch(`/api/auth/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
    });
  } catch {
    return { status: 0 };
  }
  if (res.ok) return null;
  const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  return { status: res.status, code: data.code, message: data.message };
}

/** One form for both "Log in" and "Create account". */
export function LoginForm() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The error code, shown small under the friendly message (helps fix problems).
  const [detail, setDetail] = useState<string | null>(null);

  const isSignup = mode === "signup";

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setDetail(null);
    setConfirm("");
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDetail(null);

    if (isSignup) {
      if (password.length < MIN_PASSWORD) {
        setError(`Password must be at least ${MIN_PASSWORD} characters.`);
        return;
      }
      if (password !== confirm) {
        setError("The two passwords are not the same.");
        return;
      }
    }

    setLoading(true);
    const cleanEmail = email.trim().toLowerCase();
    const err = isSignup
      ? await callAuth("sign-up/email", { email: cleanEmail, password, name: cleanEmail.split("@")[0] })
      : await callAuth("sign-in/email", { email: cleanEmail, password });
    if (err) {
      console.error(`[${mode}] login error:`, err.status, err.code);
      setError(friendlyError(err, mode));
      setDetail(err.code ? `${err.code} (${err.status})` : err.status ? `HTTP ${err.status}` : null);
      setLoading(false);
      return;
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="email" className="text-base">
          Email
        </Label>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="h-11 text-base"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password" className="text-base">
          Password
        </Label>
        <Input
          id="password"
          type="password"
          autoComplete={isSignup ? "new-password" : "current-password"}
          required
          minLength={isSignup ? MIN_PASSWORD : undefined}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="h-11 text-base"
        />
      </div>
      {isSignup && (
        <div className="space-y-2">
          <Label htmlFor="confirm" className="text-base">
            Password again
          </Label>
          <Input
            id="confirm"
            type="password"
            autoComplete="new-password"
            required
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="h-11 text-base"
          />
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl bg-destructive-soft p-3 text-base text-destructive">
          <p>{error}</p>
          {detail && <p className="mt-1 text-sm opacity-80">Details: {detail}</p>}
        </div>
      )}

      <Button type="submit" disabled={loading} className="h-12 w-full text-base">
        {loading && <Loader2 className="size-5 animate-spin" aria-hidden />}
        {loading
          ? isSignup
            ? "Creating account…"
            : "Logging in…"
          : isSignup
            ? "Create account"
            : "Log in"}
      </Button>

      <p className="text-center text-base text-muted-foreground">
        {isSignup ? "Already have an account? " : "New here? "}
        <button
          type="button"
          onClick={() => switchMode(isSignup ? "login" : "signup")}
          className="font-medium text-primary underline underline-offset-4"
        >
          {isSignup ? "Log in" : "Create an account"}
        </button>
      </p>
    </form>
  );
}
