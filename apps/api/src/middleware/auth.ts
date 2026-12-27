import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  errors,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import { problem } from "../common/problem.js";
import { env } from "../config/env.js";
import { isAccountDeleted } from "../db/deleted-accounts.js";
import { deleteSignIn } from "../lib/delete-sign-in.js";
import { errorMessage, log } from "./logger.js";

export type AuthEnv = { Variables: { userId: string; email: string; name?: string } };

const secret = env.SUPABASE_JWT_SECRET && new TextEncoder().encode(env.SUPABASE_JWT_SECRET);
const issuer = new URL("/auth/v1", env.SUPABASE_URL).href;

class KeyFetchError extends Error {}

const keyFetchCooldownMs = 10_000;
let retryKeysAt = 0;

function keyFetchFailed(): never {
  const now = Date.now();
  if (now >= retryKeysAt) {
    retryKeysAt = now + keyFetchCooldownMs;
    log.error("Sign-in key fetch failed");
  }
  throw new KeyFetchError();
}

const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
  async [customFetch](url, options) {
    if (Date.now() < retryKeysAt) throw new KeyFetchError();
    return fetch(url, options);
  },
});

function hasInvalidClaims(token: string) {
  try {
    const { exp, nbf, iss, aud, sub } = decodeJwt(token);
    const now = Math.floor(Date.now() / 1000);
    return (
      !sub ||
      iss !== issuer ||
      !(Array.isArray(aud) ? aud.includes("authenticated") : aud === "authenticated") ||
      (nbf !== undefined && (typeof nbf !== "number" || nbf > now)) ||
      (exp !== undefined && (typeof exp !== "number" || exp <= now))
    );
  } catch {
    return true;
  }
}

/** HS256 uses the JWT secret. All lookup errors except key mismatches are outages so users stay signed in. Only fetches pause so jose can still verify tokens with fresh keys. */
const getKey: JWTVerifyGetKey = (header, token) => {
  if (header.alg === "HS256" && secret) return secret;
  return jwks(header, token).catch((error: unknown) => {
    if (error instanceof KeyFetchError) throw error;
    if (error instanceof errors.JWKSNoMatchingKey) throw error;
    if (error instanceof errors.JWKSMultipleMatchingKeys) throw error;
    return keyFetchFailed();
  });
};

/**
 * Allow DELETE /me after deletion so sign-in removal can retry.
 *
 * @remarks
 * Tests use DEV_USER_ID and Google supplies the name via user_metadata.
 */
async function authenticate(c: Context<AuthEnv>) {
  if (env.NODE_ENV === "test") {
    c.set("userId", env.DEV_USER_ID);
    c.set("email", `${env.DEV_USER_ID}@example.com`);
    return;
  }
  const token = c.req.header("Authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return problem(c, 401, "Unauthorized", "Sign in to continue.");
  let payload;
  try {
    const verified = await jwtVerify(token, getKey, {
      algorithms: secret ? ["HS256", "ES256", "RS256"] : ["ES256", "RS256"],
      audience: "authenticated",
      issuer,
    });
    payload = verified.payload;
  } catch (error) {
    if (error instanceof KeyFetchError && !hasInvalidClaims(token)) {
      return problem(
        c,
        503,
        "Service Unavailable",
        "We cannot check your session. Try again later.",
        { code: "sign_in_unavailable" },
      );
    }
  }
  if (!payload?.sub)
    return problem(c, 401, "Unauthorized", "Your session is not valid. Sign in again.");
  if (c.req.method !== "DELETE" || c.req.path !== "/me") {
    const deleted = await isAccountDeleted(payload.sub).catch((error: unknown) => {
      log.error("Account deletion lookup failed", errorMessage(error));
      return undefined;
    });
    if (deleted === undefined)
      return problem(
        c,
        503,
        "Service Unavailable",
        "We cannot check your session. Try again later.",
      );
    if (deleted) {
      const failure = await deleteSignIn(payload.sub);
      if (failure) log.warn("Sign-in deletion failed", failure);
      return problem(c, 401, "Unauthorized", "Your session is not valid. Sign in again.");
    }
  }
  c.set("userId", payload.sub);
  c.set("email", typeof payload.email === "string" ? payload.email : "");
  c.set("name", profileName(payload.user_metadata));
}

export const auth = createMiddleware<AuthEnv>(async (c, next) => {
  c.header("Cache-Control", "no-store");
  const failure = await authenticate(c);
  if (failure) return failure;
  await next();
  c.header("Cache-Control", "no-store");
});

function profileName(metadata: unknown) {
  if (!metadata || typeof metadata !== "object") return undefined;
  const { full_name: fullName, name } = metadata as Record<string, unknown>;
  if (typeof fullName === "string" && fullName.trim()) return fullName.trim();
  if (typeof name === "string" && name.trim()) return name.trim();
  return undefined;
}
