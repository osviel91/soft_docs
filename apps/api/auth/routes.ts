/**
 * The authentication routes (ADR-041).
 *
 * Four routes, and the shape of each is deliberate:
 *
 * - `GET /auth/login` starts a login: generate state, nonce and a PKCE verifier,
 *   put them in a signed short-lived cookie, redirect to the provider.
 * - `GET /auth/callback` verifies the state, exchanges the code, verifies the ID
 *   token, maps `(issuer, subject)` onto an internal user, creates a session row
 *   and sets the session cookie. It never trusts the query string beyond `code`
 *   and `state`.
 * - `POST /auth/logout` revokes the session server-side, clears the cookie, and
 *   optionally sends the browser to the provider's end-session endpoint.
 * - `GET /api/me` answers who is signed in, and is happy to answer "nobody".
 *
 * Two behaviours worth naming because they are security decisions rather than
 * conveniences:
 *
 * - **The provider's error is not echoed.** A failed exchange logs a correlation
 *   id and redirects with a short code; it never renders provider detail into
 *   the page.
 * - **The raw ID token is not kept.** It is verified and discarded; the session
 *   is ours, and the browser holds only our own session cookie.
 */
import { createHash } from "node:crypto";
import {
  cookie,
  clearCookie,
  errorResponse,
  json,
  parseJsonBody,
  redirect,
} from "../http/http";
import type { ServerRequest, ServerResponse } from "../http/http";
import { guarded } from "../http/errors";
import { correlationId } from "../http/node-server";
import type { AppDependencies } from "../app";
import {
  SESSION_COOKIE,
  createSessionToken,
  hashSessionToken,
  sessionIdOf,
} from "../context";
import {
  LOGIN_COOKIE,
  decodeLoginState,
  encodeLoginState,
  safeReturnTo,
} from "./login-state";
import {
  createCodeVerifier,
  createOidcClient,
  randomToken,
  type OidcClient,
} from "./oidc";
import { OidcError } from "./oidc";
import { hashPassword, verifyPassword } from "./password";

/** The routes the authentication surface exposes. */
export interface AuthRoutes {
  login(request: ServerRequest): Promise<ServerResponse>;
  callback(request: ServerRequest): Promise<ServerResponse>;
  register(request: ServerRequest): Promise<ServerResponse>;
  localLogin(request: ServerRequest): Promise<ServerResponse>;
  redeemPasswordRecovery(request: ServerRequest): Promise<ServerResponse>;
  logout(request: ServerRequest): Promise<ServerResponse>;
  endSession(request: ServerRequest): Promise<ServerResponse>;
}

/** Build the OIDC client from a validated configuration, or `null`. */
export function oidcClientFor(
  dependencies: AppDependencies,
): OidcClient | null {
  const oidc = dependencies.config.oidc;
  if (oidc === null) return null;
  const settings = {
    issuer: oidc.issuer,
    clientId: oidc.clientId,
    clientSecret: oidc.clientSecret,
    redirectUri: oidc.redirectUri,
  };
  return createOidcClient(
    dependencies.config.oidcFetch === undefined
      ? settings
      : { ...settings, fetch: dependencies.config.oidcFetch },
  );
}

/** Reduce a request's user agent to something loggable and bounded. */
function userAgentOf(request: ServerRequest): string | null {
  const value = request.headers["user-agent"];
  if (value === undefined) return null;
  return value.slice(0, 300);
}

/** Build the authentication routes over the application's dependencies. */
export function createAuthRoutes(
  dependencies: AppDependencies,
  client: OidcClient | null = oidcClientFor(dependencies),
): AuthRoutes {
  const { audit, config, sessions, users } = dependencies;

  const recordAudit = (event: Parameters<typeof audit.record>[0]) =>
    audit.record(event).catch((error: unknown) => {
      process.stderr.write(
        `authentication audit failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });

  /** Clear the login-state cookie on every completion path. */
  const clearLogin = () => clearCookie(LOGIN_COOKIE, { path: "/" });

  /** A login failure that tells the browser nothing beyond "try again". */
  const failedLogin = (requestId: string, reason: string): ServerResponse => {
    process.stderr.write(`${requestId} login failed: ${reason}\n`);
    return redirect("/?auth=failed", 303);
  };

  const createSessionCookie = async (
    request: ServerRequest,
    userId: string,
  ) => {
    const sessionId = crypto.randomUUID();
    const token = createSessionToken(sessionId);
    await sessions.create({
      id: sessionId,
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt: new Date(Date.now() + config.sessionTtlSeconds * 1000),
      userAgent: userAgentOf(request),
    });
    return cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.secureCookies,
      sameSite: "Lax",
      maxAgeSeconds: config.sessionTtlSeconds,
    });
  };

  return {
    async login(request) {
      return guarded(correlationId(request), async () => {
        if (client === null) {
          return errorResponse(
            503,
            "unavailable",
            "Sign-in is not configured on this server.",
          );
        }
        const transaction = {
          state: randomToken(24),
          nonce: randomToken(24),
          codeVerifier: createCodeVerifier(),
          returnTo: safeReturnTo(request.query.returnTo),
        };
        const authorizationUrl = await client.authorizationUrl(transaction);
        const response = redirect(authorizationUrl, 302);
        return {
          ...response,
          headers: [
            ...response.headers,
            cookie(
              LOGIN_COOKIE,
              encodeLoginState(config.cookieSecret, transaction),
              {
                httpOnly: true,
                secure: config.secureCookies,
                sameSite: "Lax",
                maxAgeSeconds: 600,
              },
            ),
          ],
        };
      });
    },

    async callback(request) {
      return guarded(correlationId(request), async () => {
        const requestId = correlationId(request);
        if (client === null) {
          return errorResponse(
            503,
            "unavailable",
            "Sign-in is not configured on this server.",
          );
        }

        const transaction = decodeLoginState(
          config.cookieSecret,
          request.cookies[LOGIN_COOKIE],
        );
        if (transaction === null) {
          const response = failedLogin(requestId, "no usable login state");
          return { ...response, headers: [...response.headers, clearLogin()] };
        }

        // The state in the query must match the state this browser was given.
        const suppliedState = request.query.state ?? "";
        if (suppliedState === "" || suppliedState !== transaction.state) {
          const response = failedLogin(requestId, "state mismatch");
          return { ...response, headers: [...response.headers, clearLogin()] };
        }

        const code = request.query.code;
        if (code === undefined || code === "") {
          // The provider reported a failure (or the user declined).
          const response = failedLogin(
            requestId,
            `no authorization code (${request.query.error ?? "unknown"})`,
          );
          return { ...response, headers: [...response.headers, clearLogin()] };
        }

        let identity;
        try {
          identity = await client.exchange(code, transaction);
        } catch (error) {
          const reason =
            error instanceof OidcError
              ? `${error.kind}: ${error.message}`
              : "unexpected error";
          const response = failedLogin(requestId, reason);
          return { ...response, headers: [...response.headers, clearLogin()] };
        }

        let user = await users.findOrCreateByExternalIdentity(identity);
        if (
          config.platformAdminEmail !== null &&
          user.email?.toLowerCase() === config.platformAdminEmail &&
          user.status !== "SUSPENDED" &&
          (!user.platformAdmin ||
            user.status !== "ACTIVE" ||
            user.activatedAt === null)
        ) {
          await dependencies.sql.query(
            "UPDATE users SET platform_admin = true, status = 'ACTIVE', activated_at = COALESCE(activated_at, now()), updated_at = now() WHERE id = $1",
            [user.id],
          );
          user = { ...user, platformAdmin: true, status: "ACTIVE", activatedAt: user.activatedAt ?? new Date() };
        } else if (
          config.platformAdminEmail !== null &&
          user.status === "ACTIVE" &&
          user.activatedAt === null
        ) {
          await dependencies.sql.query(
            "UPDATE users SET status = 'PENDING', updated_at = now() WHERE id = $1",
            [user.id],
          );
          user = { ...user, status: "PENDING" };
        }
        if (user.status !== "ACTIVE") {
          await recordAudit({
            action: "login.rejected",
            subjectUserId: user.id,
            actorType: "system",
            actorId: "system",
            authType: "oauth",
            requestId,
            detail: { reason: "account_not_active" },
          });
          process.stderr.write(`${requestId} login rejected: account is ${user.status.toLowerCase()}\n`);
          const response = redirect(`/?auth=${user.status.toLowerCase()}`, 303);
          return { ...response, headers: [...response.headers, clearLogin()] };
        }
        const sessionCookie = await createSessionCookie(request, user.id);
        const response = redirect(safeReturnTo(transaction.returnTo), 303);
        return {
          ...response,
          headers: [...response.headers, sessionCookie, clearLogin()],
        };
      });
    },

    async register(request) {
      return guarded(correlationId(request), async () => {
        const body = parseJsonBody(request.body);
        const email = normalizedEmail(body.email);
        const password = typeof body.password === "string" ? body.password : "";
        if (!isEmail(email)) {
          return errorResponse(422, "invalid", "Enter a valid email address.");
        }
        if (password.length < 12) {
          return errorResponse(
            422,
            "invalid",
            "Password must be at least 12 characters.",
          );
        }
        const existing = await users.findLocalByEmail(email);
        if (existing) {
          return errorResponse(
            409,
            "conflict",
            "An account with that email already exists. Sign in with that account to accept the invitation.",
          );
        }
        const displayName =
          typeof body.displayName === "string" && body.displayName.trim() !== ""
            ? body.displayName.trim().slice(0, 120)
            : email.split("@", 1)[0];
        const passwordData = await hashPassword(password);
        try {
          const user = await users.createLocalAccount({
            email,
            displayName,
            passwordSalt: passwordData.salt,
            passwordHash: passwordData.hash,
          });
          await recordAudit({
            action: "account.registered",
            subjectUserId: user.id,
            authType: "local",
            requestId: correlationId(request),
          });
        } catch (error) {
          const databaseError = error as { code?: unknown; constraint?: unknown };
          if (databaseError.code !== "23505" || databaseError.constraint !== "local_credentials_email_unique") throw error;
          return errorResponse(409, "conflict", "An account with that email already exists. Sign in with that account to accept the invitation.");
        }
        return json(202, {
          status: "PENDING",
          message: "Your account is awaiting administrator approval.",
        });
      });
    },

    async localLogin(request) {
      return guarded(correlationId(request), async () => {
        const body = parseJsonBody(request.body);
        const email = normalizedEmail(body.email);
        const password = typeof body.password === "string" ? body.password : "";
        const record = isEmail(email)
          ? await users.findLocalByEmail(email)
          : null;
        const valid = record
          ? await verifyPassword(
              password,
              record.passwordSalt,
              record.passwordHash,
            )
          : false;
        if (!record || !valid) {
          await recordAudit({
            action: "login.rejected",
            subjectUserId: record?.user.id ?? null,
            actorType: "system",
            actorId: "system",
            authType: "local",
            requestId: correlationId(request),
            detail: { reason: "invalid_credentials" },
          });
          return errorResponse(
            401,
            "unauthorized",
            "Invalid email or password.",
          );
        }
        if (record.user.status !== "ACTIVE" && !record.user.platformAdmin) {
          await recordAudit({
            action: "login.rejected",
            subjectUserId: record.user.id,
            actorType: "system",
            actorId: "system",
            authType: "local",
            requestId: correlationId(request),
            detail: { reason: "account_not_active" },
          });
          return errorResponse(
            403,
            "forbidden",
            record.user.status === "PENDING"
              ? "Your account is awaiting administrator approval."
              : "This account cannot sign in.",
          );
        }
        const sessionCookie = await createSessionCookie(
          request,
          record.user.id,
        );
        return json(200, { status: "authenticated" }, [sessionCookie]);
      });
    },

    async redeemPasswordRecovery(request) {
      return guarded(correlationId(request), async () => {
        const body = parseJsonBody(request.body);
        const token = typeof body.token === "string" ? body.token : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (password.length < 12) {
          return errorResponse(422, "invalid", "Password must be at least 12 characters.");
        }
        const tokenHash = createHash("sha256").update(token).digest("hex");
        const passwordData = await hashPassword(password);
        const userId = await dependencies.sql.transaction(async (tx) => {
          const found = await tx.query(
            `SELECT user_id FROM password_recovery_tokens
              WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
              FOR UPDATE`,
            [tokenHash],
          );
          if (!found.rows[0]) return null;
          const id = String(found.rows[0].user_id);
          const updated = await tx.query(
            `UPDATE local_credentials SET password_salt = $2, password_hash = $3
              WHERE user_id = $1`,
            [id, passwordData.salt, passwordData.hash],
          );
          if (updated.rowCount !== 1) return null;
          await tx.query(
            "UPDATE password_recovery_tokens SET consumed_at = now() WHERE token_hash = $1",
            [tokenHash],
          );
          await tx.query(
            "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            [id],
          );
          return id;
        });
        if (userId === null) return errorResponse(400, "invalid", "This recovery code is invalid or expired.");
        await recordAudit({
          action: "account.password_reset",
          subjectUserId: userId,
          actorType: "system",
          actorId: "system",
          authType: "local",
          requestId: correlationId(request),
        });
        return json(200, { status: "password_updated" });
      });
    },

    async logout(request) {
      return guarded(correlationId(request), async () => {
        // The session is identified by the cookie, never by a body or a query
        // parameter: a caller-supplied identifier would make "log someone else
        // out" a denial-of-service primitive. Revoking is idempotent, and a
        // cookie that names no session is simply cleared.
        const raw = request.cookies[SESSION_COOKIE] ?? "";
        const id = sessionIdOf(raw);
        if (id !== null) await sessions.revoke(id).catch(() => {});
        return json(204, null, [clearCookie(SESSION_COOKIE)]);
      });
    },

    /**
     * Send the browser to the provider's end-session endpoint, if it has one.
     *
     * Logout has already happened server-side by the time this runs; this only
     * ends the provider's own session, which is what a user expects when they
     * sign out of a shared machine.
     */
    async endSession(request) {
      return guarded(correlationId(request), async () => {
        const registry = dependencies.config.oidc;
        if (client === null || registry === null) return redirect("/", 302);
        const url = await client.endSessionUrl({
          postLogoutRedirectUri: registry.postLogoutRedirectUri,
        });
        return redirect(url ?? "/", 302);
      });
    },
  };
}

function normalizedEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
