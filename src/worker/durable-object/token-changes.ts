import type { HranaAuth } from "../auth/hrana-auth";
import { epochSeconds } from "../auth/hrana-jwt";
import { HranaError } from "../errors";

/** How long a change is remembered. Longer than any D1 query that may have read older data. */
const RETENTION_SECONDS = 600;

/**
 * Remembers recent revocations and expiry reductions.
 *
 * A token is verified against D1 asynchronously. If it is revoked while the query is in flight, the
 * query may still report it as active. Applying the recent changes afterwards closes that gap.
 */
export class TokenChanges {
  /** Expiry time in epoch seconds, or `null` for a revocation, by token ID. */
  readonly #changes = new Map<string, { expiresAt: number | null; recordedAt: number }>();

  /**
   * Records that a token was revoked.
   *
   * @param jti - ID of the revoked token.
   */
  revoke(jti: string): void {
    this.#changes.set(jti, { expiresAt: null, recordedAt: epochSeconds() });
  }

  /**
   * Records that a token expires earlier. Does not undo a revocation or an earlier expiry.
   *
   * @param jti - ID of the token.
   * @param expiresAt - New expiry time in epoch seconds.
   */
  limitExpiry(jti: string, expiresAt: number): void {
    const known = this.#changes.get(jti);
    if (known?.expiresAt === null) return;
    this.#changes.set(jti, {
      expiresAt: Math.min(expiresAt, known?.expiresAt ?? expiresAt),
      recordedAt: epochSeconds(),
    });
  }

  /**
   * Applies the recorded changes to the result of an authentication.
   *
   * @param auth - Access that was granted earlier.
   * @returns The access with its effective expiry time.
   * @throws {@link HranaError} `AUTH_TOKEN_INACTIVE` if the token has been revoked, or
   * `AUTH_JWT_EXPIRED` if it has expired.
   */
  apply(auth: HranaAuth): HranaAuth {
    const change = this.#changes.get(auth.jti);
    if (change?.expiresAt === null) {
      throw new HranaError("AUTH_TOKEN_INACTIVE", "API key is no longer active");
    }
    const expiresAt =
      change === undefined
        ? auth.expiresAt
        : Math.min(change.expiresAt, auth.expiresAt ?? change.expiresAt);
    if (expiresAt !== null && expiresAt <= epochSeconds()) {
      throw new HranaError("AUTH_JWT_EXPIRED", "API key has expired");
    }
    return { ...auth, expiresAt };
  }

  /** Forgets changes that every new D1 query is certain to see. */
  sweep(): void {
    const oldest = epochSeconds() - RETENTION_SECONDS;
    for (const [jti, { recordedAt }] of this.#changes) {
      if (recordedAt < oldest) this.#changes.delete(jti);
    }
  }
}
