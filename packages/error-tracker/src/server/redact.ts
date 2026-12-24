/**
 * Masks credential-shaped strings in text the server reporter stores. This is
 * a net for the common shapes, not a guarantee: a secret in any other form is
 * stored as it appears.
 */

const MASK = "[redacted]";

/**
 * The patterns `maskSecrets` replaces, in order. Each match becomes
 * `[redacted]`; for `Bearer` and `Basic`, the scheme word is kept.
 *
 * Prefixed keys must have at least 16 characters after the prefix. Where the
 * prefix alone could start an ordinary identifier, such as the constraint
 * name `pk_user_roles_unique` in a database error, one of those characters
 * must also be a digit. `sk_live_` and the GitHub prefixes are specific
 * enough to match without one.
 */
export const REDACTION_PATTERNS: readonly RegExp[] = [
  // `Authorization: Bearer <anything up to whitespace>`
  /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi,
  // `Authorization: Basic <base64 of user:password>`. Needs an upper-case letter, digit,
  // `+`, `/` or `=` after the first character, so prose such as "Basic authentication" is kept.
  /\b([Bb]asic)\s+(?=[A-Za-z0-9+/]+[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/g,
  // JSON Web Tokens: base64url header and payload, optional signature.
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
  // Stripe keys that name their mode, webhook secrets, and GitHub tokens.
  /\b(?:(?:sk|rk|pk)_(?:live|test)|whsec|github_pat|gh[pousr])_[A-Za-z0-9_]{16,}/g,
  // Any other sk_, rk_ or pk_ key.
  /\b(?:sk|rk|pk)_(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]{16,}/g,
];

/** Replaces every `REDACTION_PATTERNS` match in `text` with `[redacted]`. */
export function maskSecrets(text: string): string {
  let masked = text;
  for (const pattern of REDACTION_PATTERNS) {
    masked = masked.replace(pattern, (match: string, scheme?: string) =>
      typeof scheme === "string" ? `${scheme} ${MASK}` : MASK
    );
  }
  return masked;
}
