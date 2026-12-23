// Shared fail-closed secret check. Every write function carries an identical
// copy of everything below this header comment; tests/sync_test.ts fails if
// any copy drifts apart.
export const RESTRICTED_PATTERNS: [RegExp, string][] = [
  [/\b\d{3}-?\d{2}-?\d{4}\b/, "ssn_pattern"],
  [/\b[A-Z]{1,2}\d{6,9}\b/, "passport_pattern"],
  [/\b\d{8,17}\b.*\b(account|routing|iban)\b/i, "bank_account"],
  [/\b(account|routing)\b.*\b\d{8,17}\b/i, "bank_account"],
  [/\b(sk-|pk_live_|sk_live_|ghp_|gho_|AKIA)[A-Za-z0-9]{10,}/i, "api_key"],
  [/\bsk-(?=[\w-]{0,200}\d)[\w-]{20,}/, "api_key"],
  [/\b(rk_live_|whsec_|gh[usr]_|github_pat_|sbp_|sb_secret_|vc[kpiar]_|xox[abeprs]-|AIza)[\w-]{20,}/, "api_key"],
  [/\bASIA[A-Z0-9]{16}\b/, "api_key"],
  [/\beyJ[\w-]{10,2000}\.eyJ[\w-]{10,4000}\.[\w-]{10,}/, "signed_token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private_key"],
  [/\bpassword\s*[:=]\s*\S+/i, "password_value"],
  [/\b(password|passcode|passphrase)\s+is\s+(?=\S*\d)(?=\S*[a-z])\S{8,}/i, "password_value"],
  // The two lookarounds skip digits that are one end of a record id (UUID).
  [/(?<!\b[\da-f]{8}(?:-[\da-f]{4}){2}-)\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b(?!-[\da-f]{4}-[\da-f]{12}\b)/i, "credit_card"],
];

/** Why this text may not be stored, or null if it may. Never returns the text itself. */
export function restrictedReason(text: string): string | null {
  for (const [pattern, reason] of RESTRICTED_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return null;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CONTEXTUAL_CREDENTIAL = /(?:^|[\s_-])(password|passwd|passcode|passphrase)\s*[:=]\s*\S+/i;

/**
 * Recursive fail-closed secret check for any value (strings, numbers, arrays,
 * nested objects, and object keys) at any depth. Runs contextual credential
 * checks (password: value and similar) before exempting ordinary UUID id fields.
 */
export function restrictedReasonInMetadata(
  value: unknown,
  key = "",
  seen = new WeakSet<object>(),
): string | null {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    if (key && CONTEXTUAL_CREDENTIAL.test(`${key}: ${text}`)) return "password_value";
    if (typeof value === "number" && !Number.isInteger(value)) return null;
    if (UUID.test(text)) return null;
    return restrictedReason(text) ?? (key ? restrictedReason(`${key}: ${text}`) : null);
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return null;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          const reason = restrictedReasonInMetadata(item, key, seen);
          if (reason) return reason;
        }
        return null;
      }
      for (const [k, v] of Object.entries(value)) {
        const reason = restrictedReason(k) ?? restrictedReasonInMetadata(v, k, seen);
        if (reason) return reason;
      }
      return null;
    } finally {
      seen.delete(value);
    }
  }
  return null;
}
