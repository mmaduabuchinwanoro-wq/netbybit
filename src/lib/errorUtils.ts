export const FRIENDLY_MESSAGES = {
  network: 'Network problem. Please check your connection and try again.',
  auth: 'Incorrect email or password. Please try again.',
  session: 'Please refresh the page and try again.',
  general: 'Something went wrong. Please try again in a moment.',
} as const;

const NETWORK_ERROR_PATTERN =
  /(failed to fetch|fetch failed|load failed|networkerror|network error|network request failed|network problem|client is offline|device is offline|you are offline|err_network|err_internet_disconnected|err_connection|econnrefused|econnreset|enotfound|etimedout|deadline-exceeded|connection refused|connection reset|connection timed out|socket hang up|request timed out|timed out|\btimeout\b|unable to reach|could not connect|unreachable|auth\/network-request-failed)/i;

const AUTH_CREDENTIAL_PATTERN =
  /(auth\/wrong-password|auth\/invalid-credential|auth\/invalid-login-credentials|auth\/user-not-found|auth\/invalid-email|invalid credentials|invalid email address or password|invalid email or password|incorrect email or password|wrong password|invalid password|invalid login|account not found or password)/i;

const SESSION_PERMISSION_PATTERN =
  /(permission-denied|permission_denied|insufficient permissions|missing or insufficient permissions|unauthorized|forbidden|session expired|token expired|invalid token|expired token|\bjwt\b|not authenticated|authentication required|auth\/requires-recent-login|auth\/id-token-expired|auth\/user-token-expired|request failed with status 40[13]|server status 40[13]|http\s*40[13]|status[:\s]+40[13]|server rejected.*40[13])/i;

const RAW_TECHNICAL_PATTERN =
  /(firebase|firebaseerror|auth\/|firestore\/|firestore|quota exceeded|resource-exhausted|operationtype|aborterror|the operation was aborted|typeerror|syntaxerror|referenceerror|rangeerror|internal server error|server error|server status \d+|request failed with status \d+|server rejected|database error|mongodb|mongoose|prisma|postgres|mysql|sqlite|\bsmtp\b|nodemailer|vapid|web-push|invalid json response|unexpected token|function_invocation_failed|bad gateway|service unavailable|gateway timeout|err_[a-z_]+|\[object object\]|\n\s*at\s+)/i;

function extractRawMessage(err: unknown): string {
  if (err instanceof Error) return err.message || '';
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.error === 'string') return obj.error;
    if (typeof obj.code === 'string') return obj.code;
  }
  return '';
}

function extractRawCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj.code === 'string') return obj.code;
  }
  return '';
}

export function toFriendlyErrorMessage(
  err: unknown,
  fallback: string = FRIENDLY_MESSAGES.general
): string {
  const raw = extractRawMessage(err);
  const code = extractRawCode(err);
  const trimmed = raw.trim();
  const combined = `${code} ${trimmed}`.trim();

  if (!combined) {
    if (err) {
      console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    }
    return fallback;
  }

  const looksLikeJson =
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'));

  if (NETWORK_ERROR_PATTERN.test(combined)) {
    console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    return FRIENDLY_MESSAGES.network;
  }

  if (AUTH_CREDENTIAL_PATTERN.test(combined)) {
    console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    return FRIENDLY_MESSAGES.auth;
  }

  if (SESSION_PERMISSION_PATTERN.test(combined)) {
    console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    return FRIENDLY_MESSAGES.session;
  }

  if (looksLikeJson || RAW_TECHNICAL_PATTERN.test(combined) || trimmed.length > 260) {
    console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    return FRIENDLY_MESSAGES.general;
  }

  return trimmed;
}

