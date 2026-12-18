const RAW_TECHNICAL_PATTERN =
  /(firebase|firebaseerror|auth\/|firestore\/|permission-denied|insufficient permissions|quota exceeded|client is offline|deadline-exceeded|operationtype|load failed|failed to fetch|networkerror|network request failed|aborterror|the operation was aborted|typeerror|syntaxerror|referenceerror|internal server error|server status \d+|invalid json response|unexpected token|function_invocation_failed|econnrefused|enotfound|etimedout|\[object object\]|\n\s*at\s+)/i;

export function toFriendlyErrorMessage(
  err: unknown,
  fallback = 'Unable to complete request right now. Please try again.'
): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : (err as any)?.message
      ? String((err as any).message)
      : '';

  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }

  const looksLikeJson =
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'));

  if (looksLikeJson || RAW_TECHNICAL_PATTERN.test(trimmed) || trimmed.length > 260) {
    console.error('[CLIENT SANITIZED TECHNICAL ERROR]', err);
    return fallback;
  }

  return trimmed;
}
