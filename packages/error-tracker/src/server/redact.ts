/**
 * Masks credential-shaped strings in text the server reporter stores. This is
 * a net for the common shapes, not a guarantee: a secret in any other form is
 * stored as it appears.
 */

export const MASK = "[redacted]";

/**
 * The patterns `maskSecrets` replaces, in order. Each match becomes
 * `[redacted]`; a pattern's first group is text to keep in front of it.
 *
 * Prefixed keys must have at least 16 characters after the prefix. Where the
 * prefix alone could start an ordinary identifier, such as the constraint
 * name `pk_user_roles_unique` in a database error, one of those characters
 * must also be a digit. `sk_live_` and the GitHub prefixes are specific
 * enough to match without one.
 */
export const REDACTION_PATTERNS: readonly RegExp[] = [
  // The user and password in a URL such as `postgres://user:password@host/db`,
  // or a lone user or token before the `@`. First, because a key masked inside
  // a password would hide the rest of it. A password may hold `/`, `?`, `#`
  // or `@` unescaped. A port followed by a path, as in
  // `http://localhost:3000/@scope`, is not a password. Not caught: a password
  // holding whitespace, a double quote, a backquote or any of `<>{}[]|\^`.
  /(:\/\/)(?:[^\s"`<>{}[\]|\\^:/?#@]*:(?!\d{1,5}[/?#])(?:(?!:\/\/)[^\s"`<>{}[\]|\\^])+|[^\s"`<>{}[\]|\\^:/?#@]+)(?=@)/g,
  // `Authorization: Bearer <anything up to whitespace>`
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  // Whatever follows `Basic` in an `Authorization` header is a credential, also
  // when the header is quoted, as in a printed headers object or JSON.
  /\b(Authorization[\s\\"']*[:=][\s\\"'[]*Basic\s+)[\w.~+/=-]+/gi,
  // `Basic <base64 of user:password>` anywhere else, the scheme in any case.
  // A word is masked when either holds:
  // - It is base64 with a `:` in the decoded text, which every valid
  //   credential has, however short. The colon is `O[g-v]`, `?[DTjz][o-r]` or
  //   `??[AEIMQUYcgkosw048]6`, by its position in a group of four characters.
  //   `O[g-v]` at the very start (an empty user name) also needs an upper-case
  //   letter, digit, `+`, `/` or `=` later, so "Basic Operations" is kept.
  // - It has 8 or more characters, with a digit, `+`, `/`, `=` or a lower-case
  //   letter followed by an upper-case one, for a credential that is damaged.
  // Prose such as "Basic authentication" is kept in any case. Not caught: a
  // damaged credential under 8 characters or made only of letters in one case
  // (or with one leading capital), a password of a few characters with an
  // empty user name whose base64 is `O` and then lower-case letters, and one
  // with other text between it and the scheme. An ordinary word that happens
  // to fit is masked.
  /\b([Bb][Aa][Ss][Ii][Cc]\s+)(?:(?=(?:[\w+/-]{4})*(?:[\w+/-][DTjz][o-r]|[\w+/-]{2}[AEIMQUYcgkosw048]6))|(?=(?:[\w+/-]{4})+O[g-v])|(?=O[g-v][\w+/-]*[A-Z0-9+/=])|(?=[\w+/-]{8})(?=[\w+/-]*(?:[0-9+/=]|[a-z][A-Z])))[\w+/-]+={0,2}/g,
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
    masked = masked.replace(pattern, (match: string, kept?: string) =>
      typeof kept === "string" ? kept + MASK : MASK
    );
  }
  return masked;
}
