/** Removes anything key-shaped from a Stripe message before it is stored or thrown. */
export function redact(message: string): string {
  return message.replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9*]+/g, "$1_$2_[redacted]").slice(0, 1000);
}
