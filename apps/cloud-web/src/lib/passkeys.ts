"use client";

import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { api, ApiError } from "./api";

/** Passkeys work in browsers that support WebAuthn, on the web app's own name (not an IP address). */
export const passkeysSupported = () => typeof window !== "undefined" && browserSupportsWebAuthn() && !/^[\d.]+$|^\[/.test(window.location.hostname);

/** The browser's own errors, in plain words. */
function explain(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const name = (e as Error)?.name;
  if (name === "NotAllowedError" || name === "AbortError") throw new ApiError(0, "passkey_cancelled", "The passkey request was cancelled or timed out. Try again.");
  if (name === "InvalidStateError") throw new ApiError(0, "passkey_exists", "This device already has a passkey for your account.");
  throw new ApiError(0, "passkey_error", "Your browser couldn't use a passkey here. Try another way to sign in.");
}

export async function passkeySignIn(): Promise<string> {
  const o = await api<{ challengeId: string; options: never }>("POST", "/auth/passkey/options");
  const response = await startAuthentication({ optionsJSON: o.options }).catch(explain);
  return (await api<{ token: string }>("POST", "/auth/passkey", { challengeId: o.challengeId, response })).token;
}

export async function passkeyMfa() {
  const o = await api<{ challengeId: string; options: never }>("POST", "/auth/mfa/passkey/options");
  const response = await startAuthentication({ optionsJSON: o.options }).catch(explain);
  await api("POST", "/auth/mfa/passkey", { challengeId: o.challengeId, response });
}

export async function addPasskey(name: string) {
  const o = await api<{ challengeId: string; options: never }>("POST", "/auth/passkeys/options");
  const response = await startRegistration({ optionsJSON: o.options }).catch(explain);
  return api("POST", "/auth/passkeys", { challengeId: o.challengeId, name, response });
}
