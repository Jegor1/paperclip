/**
 * Words a provider or its CLI actually uses to reject a sign-in. Arbitrary text
 * that merely mentions "auth", "login" or "credential" (a failed SQL query, a
 * tool name) is not evidence: acting on it revokes a working connection.
 */
export const CLAUDE_LOGIN_PROMPT_RE =
  /(?:not\s+logged\s+in|please\s+log\s+in|please\s+run\s+(?:`?claude\s+login`?|\/login)|login\s+required|requires\s+login|\bunauthorized\b|authentication\s+required|invalid\s+api\s+key[\s\S]{0,120}(?:\/login|claude\s+login|log\s+in))/i;

/** Token-failure markers. Only apply to provider output of a failed run, never to model prose. */
export const CLAUDE_AUTH_TOKEN_FAILURE_RE =
  /(?:\bauthentication[_\s-](?:failed|error)|failed\s+to\s+authenticate|invalid\s+bearer\s+token|\b(?:invalid|expired|revoked)\b[\s\S]{0,40}\b(?:bearer|oauth|access)\s+token|\b(?:bearer|oauth|access)\s+token\b[\s\S]{0,40}\b(?:is\s+)?(?:invalid|expired|revoked)\b)/i;

const OTHER_REJECTION_RE =
  /(?:(?:\bHTTP\b|\bstatus(?:\s+code)?\b|\bAPI\s+Error\b)[\s:=]{0,4}401\b|\b401\s+unauthorized\b|\b(?:invalid|incorrect)\s+(?:x-)?api[\s_-]key\b|\bplease\s+(?:log\s*out\s+and\s+)?sign\s+in\s+again\b|\brefresh_token_(?:reused|expired|invalidated)\b)/i;

export function isProviderAuthRejectionText(text: string | null | undefined): boolean {
  // A database failure quotes our own SQL and parameters, never the provider.
  if (!text || /\bFailed query:/.test(text)) return false;
  return CLAUDE_LOGIN_PROMPT_RE.test(text) || CLAUDE_AUTH_TOKEN_FAILURE_RE.test(text) || OTHER_REJECTION_RE.test(text);
}
