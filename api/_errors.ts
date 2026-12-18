// Turns raw Google/Gemini failures into a short plain-language reason.
// The leading underscore keeps Vercel from treating this file as an endpoint.

export type FailureReason =
  | "credits"
  | "spend_cap"
  | "key"
  | "bad_model"
  | "quota"
  | "rate_limit"
  | "timeout"
  | "overloaded"
  | "bad_output"
  | "other";

export interface Failure {
  reason: FailureReason;
  message: string;
  status: number;
  /** Worth trying the next model in the chain. */
  transient: boolean;
}

const FAILURES: Record<FailureReason, Omit<Failure, "reason">> = {
  credits: { message: "Google says your prepaid credit is used up. Add funds in AI Studio billing, then retry.", status: 402, transient: false },
  spend_cap: { message: "Your Google monthly spend cap was reached. Raise it in AI Studio billing, then retry.", status: 402, transient: false },
  key: { message: "Google rejected the API key. Check GEMINI_API_KEY in Vercel and the key's API restrictions.", status: 500, transient: false },
  bad_model: { message: "Google does not recognize the model name. Check GEMINI_MODEL in Vercel.", status: 500, transient: false },
  quota: { message: "Google's daily request limit for this model was reached. Try again after it resets.", status: 429, transient: true },
  rate_limit: { message: "Google is rate limiting requests. Wait a minute and retry.", status: 429, transient: true },
  timeout: { message: "The model took too long to answer. Retry.", status: 504, transient: true },
  overloaded: { message: "Google's model is overloaded right now. Retry in a minute.", status: 503, transient: true },
  bad_output: { message: "The model returned an unreadable answer. Retry.", status: 502, transient: false },
  other: { message: "Evaluation failed. Please try again.", status: 500, transient: false },
};

export function failureFor(reason: FailureReason): Failure {
  return { reason, ...FAILURES[reason] };
}

export function classifyError(error: unknown): Failure {
  const t = String(error);
  // Order matters: a 402 message also contains RESOURCE_EXHAUSTED, and the
  // spend-cap message is a 429.
  if (/prepayment credits are depleted|credits are depleted|\b402\b/i.test(t)) return failureFor("credits");
  if (/spend(ing)? cap/i.test(t)) return failureFor("spend_cap");
  if (/API_KEY_INVALID|API key not valid|API_KEY_SERVICE_BLOCKED|PERMISSION_DENIED|\b401\b|\b403\b/i.test(t)) return failureFor("key");
  if (/\b404\b|NOT_FOUND|no longer available/i.test(t)) return failureFor("bad_model");
  if (/per day|PerDay|daily/i.test(t) && /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(t)) return failureFor("quota");
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(t)) return failureFor("rate_limit");
  if (/timed out|aborted|\b504\b/i.test(t)) return failureFor("timeout");
  if (/\b(500|503)\b|UNAVAILABLE|overloaded|high demand/i.test(t)) return failureFor("overloaded");
  if (/invalid json|invalid evaluation response|no response from ai/i.test(t)) return failureFor("bad_output");
  return failureFor("other");
}

// When several parallel runs fail, report the one the user can act on.
const PRIORITY: FailureReason[] = ["credits", "spend_cap", "key", "bad_model", "quota", "rate_limit", "timeout", "overloaded", "bad_output", "other"];

export function bestFailure(errors: unknown[]): Failure {
  const all = errors.map(classifyError);
  return all.sort((a, b) => PRIORITY.indexOf(a.reason) - PRIORITY.indexOf(b.reason))[0] ?? failureFor("other");
}

export class ClassifiedError extends Error {
  failure: Failure;
  constructor(failure: Failure) {
    super(failure.message);
    this.failure = failure;
  }
}
