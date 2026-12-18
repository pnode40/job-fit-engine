// Retry wrapper: retries only on network failures (TypeError).
// Does NOT retry timeouts: the server may still be running (and billing) the original
// LLM call, so a retry would double the cost and triple the wait.
// Does NOT retry on HTTP error responses (4xx/5xx) since those are valid server responses.
async function withNetworkRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const isNetworkError = error instanceof TypeError;
      if (isNetworkError && attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

// An error that carries the server's reason code (credits, spend_cap, key, bad_model, ...).
export class EvalError extends Error {
  reason?: string;
  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason;
  }
}

// Reasons where trying the next job will fail the same way.
export const FATAL_REASONS = ["credits", "spend_cap", "key", "bad_model"];

export interface JobFitEvaluation {
  jobTitle?: string;
  company?: string;
  levelingAnalysis: string;
  matchScore: number;
  baseComposite: number;
  penaltyPoints: number;
  mustHaveGapCount: number;
  skillsScore: number;
  seniorityScore: number;
  domainScore: number;
  goodFitReasons: string[];
  badFitReasons: string[];
  recommendation: "STRONG_FIT" | "GOOD_FIT" | "PARTIAL_FIT" | "WEAK_FIT" | "DO_NOT_APPLY";
  tier?: 1 | 2 | 3 | 4;
  mustHaveRequirements?: { requirement: string; status: "met" | "partial" | "missing"; evidence: string }[];
  preferenceConflicts?: string[];
  aboveRoleLevel?: boolean;
  runScores?: number[];
  model?: string;
  recommendationReasoning: string;
  keywords: { skill: string; matched: boolean }[];
}

export interface GeneratedDocuments {
  resumeMarkdown: string;
  coverLetterMarkdown: string;
  interviewPlaybookMarkdown: string;
}

export async function evaluateJobFit(
  dossier: string,
  jobDescription: string,
  runs: 1 | 3 = 3
): Promise<JobFitEvaluation> {
  return withNetworkRetry(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);
    try {
      const response = await fetch('/api/evaluate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dossier, jobDescription, runs }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new EvalError(errorData.error || `Failed to evaluate job fit (${response.status}: ${response.statusText})`, errorData.reason);
      }

      return response.json();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new EvalError('Request timed out. Please try again.', 'timeout');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  });
}

export async function generateDocuments(
  dossier: string,
  jobDescription: string
): Promise<GeneratedDocuments> {
  return withNetworkRetry(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 180_000);
    try {
      const response = await fetch('/api/generate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ dossier, jobDescription }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Failed to generate documents (${response.status}: ${response.statusText})`);
      }

      return response.json();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new Error('Request timed out. Please try again.');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  });
}
