import { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI, Type } from "@google/genai";

// Models to try in order. If Google reports a model as overloaded or rate-limited,
// fall through to the next one instead of failing the request.
const MODEL_CHAIN = [
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  ...(process.env.GEMINI_FALLBACK_MODELS || "gemini-2.5-flash,gemini-3.8-flash").split(",").map((m) => m.trim()).filter(Boolean),
];

function isTransientError(error: unknown): boolean {
  return /\b(429|500|503|504)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|timed out|aborted/i.test(String(error));
}

// Give each model at most 20s, and the whole chain 50s (functions are capped at 60s).
// A stalled model is aborted and the next one is tried.
const PER_MODEL_TIMEOUT_MS = 20_000;
const TOTAL_BUDGET_MS = 50_000;

async function generateWithFallback<T>(call: (model: string, signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let lastError: unknown;
  for (const model of MODEL_CHAIN) {
    const remaining = deadline - Date.now();
    if (remaining < 3_000) break;
    const timeoutMs = Math.min(PER_MODEL_TIMEOUT_MS, remaining);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Model ${model} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([call(model, controller.signal), timeout]);
    } catch (error) {
      lastError = error;
      if (!isTransientError(error)) throw error;
      console.warn(JSON.stringify({ event: "model_fallback", model, error: String(error).slice(0, 200) }));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error("All models failed or timed out");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // 1. Strict Origin Validation
  const allowedOrigins = [
    process.env.ALLOWED_ORIGIN,
    process.env.APP_URL,
    'http://localhost:3000',
    'http://localhost:5173',
    'https://job-fit-engine-six-steel.vercel.app',
    'https://job-fit-engine-six.vercel.app',
    'https://job-fit-engine-six-eric-patnoudes-s-projects.vercel.app',
  ].filter(Boolean) as string[];

  const origin = req.headers.origin as string | undefined;
  // Allow same-origin requests (no Origin header) or cross-origin from allowlist
  const isAllowed = !origin || allowedOrigins.includes(origin);

  if (!isAllowed) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // 2. Preflight CORS Request Handling
  res.setHeader('Access-Control-Allow-Origin', origin ?? 'http://localhost:3000');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const startTime = Date.now();
  console.log(JSON.stringify({ event: "request_start", endpoint: "/api/evaluate", timestamp: new Date().toISOString() }));

  try {
    const { dossier, jobDescription } = req.body || {};
    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      return res.status(500).json({ error: 'Server configuration error: Missing API Key' });
    }

    if (!dossier || !jobDescription) {
      return res.status(400).json({ error: 'Missing dossier or jobDescription' });
    }
    if (typeof dossier !== 'string' || typeof jobDescription !== 'string') {
      return res.status(400).json({ error: 'dossier and jobDescription must be strings' });
    }
    // Cap inputs to prevent prompt injection via oversized payloads and runaway API costs
    const MAX_CHARS = 50_000;
    if (dossier.length > MAX_CHARS || jobDescription.length > MAX_CHARS) {
      return res.status(400).json({ error: `Input exceeds maximum length of ${MAX_CHARS} characters` });
    }

    const ai = new GoogleGenAI({ apiKey });

    const prompt = `
You are an expert career coach and technical recruiter performing a strict, forensic Fit Analysis.
I will provide you with a candidate's Master Dossier (their verified skills, experience, and background) and a target Job Description.
Your task is to score three independent dimensions of fit between the candidate and the job.

You are scoring three independent dimensions. Do not attempt to compute or suggest an overall match score or recommendation — those will be calculated from your dimensional scores. Focus on making each dimensional score as accurate as possible independently.

CRITICAL RULES:
1. ZERO HALLUCINATION: You are strictly forbidden from assuming, inventing, or hallucinating experience. If a requirement in the Job Description is not explicitly mentioned or clearly demonstrated in the Dossier, you MUST mark it as a 'gap' (badFitReason). Recognizing that a candidate's demonstrated experience in an adjacent field is relevant to a requirement is NOT hallucination — it is informed assessment. Hallucination is inventing experience that does not exist in the dossier at all.
2. IMPLICIT TRANSLATION: You may translate explicit achievements into required skills if the connection is undeniable (full credit) or reasonably defensible (partial credit). For full credit, the connection must be undeniable (e.g., managing a $5M P&L implies Financial Acumen). For partial credit, the standard is: would a reasonable hiring manager accept this experience as relevant? You must explicitly state the source of your translation and whether you are granting full or partial credit.
3. CLAIM + PROOF STRUCTURE: Every single 'goodFitReason' must follow a Claim + Proof structure. For example: "Candidate meets the [Skill] requirement, proven by their experience [Exact Metric/Achievement from Dossier]." Do not write generic praise.
4. BE CALIBRATED, NOT JUST RUTHLESS: This is a pro-grade platform. If the candidate is a weak fit, say so clearly. Do not inflate scores. But do not deflate them either.
5. CALIBRATE FOR SENIORITY & SCALE: You must aggressively evaluate the career level, scope of responsibility, and implicit compensation band of the Job Description against the candidate's actual track record. Keyword matches do not equal level matches. If the scale of the role (e.g. Director/VP $250K+) far exceeds the candidate's demonstrated scope, penalize seniorityScore proportionally to the gap in scope and responsibility and explain why.
6. DIMENSIONAL SCORING: Provide three separate dimensional scores (0-100 each):
   - skillsScore: How well the candidate's hard skills, tools, and methodologies match the JD's explicit technical requirements.
   - seniorityScore: How well the candidate's demonstrated career level, scope of responsibility, and organizational scale matches the target role's expectations.
   - domainScore: How well the candidate's industry vertical, functional expertise, and domain knowledge aligns with the target role's context.
7. EXPLICIT DISQUALIFIER RULE (HARD WALL — overrides Rule 8): When a JD explicitly states that a specific tool, platform, credential, or type of experience "does not qualify," "does not count," "is not sufficient," or uses equivalent disqualifying language for a given requirement, you MUST treat the candidate's possession of that exact thing as contributing ZERO credit toward that requirement. This is a non-negotiable hard wall. The JD author has already made the adjacency judgment and ruled it out — you may not second-guess it. Do not award partial credit for explicitly disqualified items. Each such disqualified must-have MUST be counted in mustHaveGapCount and listed as a badFitReason. Example: A JD that says "Must have: corporate LMS experience (Cornerstone, SAP SuccessFactors, Workday Learning). K-12 platforms such as Canvas LMS, Google Classroom, and Nearpod do not qualify" means a candidate whose only LMS experience is Canvas LMS has a must-have gap — full stop, zero partial credit.
8. MUST-HAVE GAP COUNT: After applying the Explicit Disqualifier Rule above, count the number of requirements in the JD that are explicitly stated as mandatory, required, or must-have that the candidate does NOT meet (including those blocked by Rule 7). Return this as mustHaveGapCount.
9. TRANSFERABLE SKILLS & ADJACENT EXPERIENCE: When a candidate lacks a specific requirement but has demonstrably adjacent experience, evaluate whether that experience reasonably bridges the gap. For example: K-12 curriculum design is relevant (not equivalent) to corporate instructional design. Quota-carrying B2B sales is relevant (not equivalent) to sales enablement. Score adjacent experience as partial credit — above zero but below what direct experience would receive. The exact score should reflect how strong the transfer logic is for the specific case. However, if the candidate's entire background is in an unrelated field with no demonstrable connection to the target role's core function, this logic does not apply — score based on actual evidence only. Important: Even when a JD explicitly welcomes career pivots or prefers adjacent backgrounds, a candidate making their first move into a new functional role — with no prior job title, formal program, or measurable output in that function — should receive dimensional scores that reflect the actual gap, not the JD's hiring intent. A JD that says it 'prefers' or 'welcomes' pivot candidates is describing hiring intent, not a waiver of the experience gap. Adjacent experience reduces the gap; it does not eliminate it. This rule does NOT apply to items that were explicitly disqualified by Rule 7.

Candidate Dossier:
${dossier}

Job Description:
${jobDescription}
`;

    const response = await generateWithFallback((model, signal) => ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        abortSignal: signal,
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            levelingAnalysis: {
              type: Type.STRING,
              description: "A strict analysis comparing the seniority, scale, and expected trajectory of the target role against the candidate's actual footprint. Must define the 'gap' if one exists.",
            },
            skillsScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing how well the candidate's hard skills, tools, and methodologies match the JD's explicit technical requirements.",
            },
            seniorityScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing how well the candidate's demonstrated career level, scope of responsibility, and organizational scale matches the target role's expectations.",
            },
            domainScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing how well the candidate's industry vertical, functional expertise, and domain knowledge aligns with the target role's context.",
            },
            goodFitReasons: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Reasons why the candidate is a good fit for the role based on their dossier.",
            },
            badFitReasons: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Reasons why the candidate might not be a good fit, or areas where they lack experience.",
            },
            recommendationReasoning: {
              type: Type.STRING,
              description: "A short paragraph explaining the candidate's fit assessment.",
            },
            keywords: {
              type: Type.ARRAY,
              description: "Top 10-15 hard skills or keywords extracted from the JD, and whether the candidate's dossier matches them.",
              items: {
                type: Type.OBJECT,
                properties: {
                  skill: { type: Type.STRING, description: "The skill or keyword." },
                  matched: { type: Type.BOOLEAN, description: "True if the candidate's dossier explicitly or implicitly demonstrates this skill." }
                },
                required: ["skill", "matched"]
              }
            },
            mustHaveGapCount: {
              type: Type.INTEGER,
              description: "The number of requirements in the JD that are explicitly stated as mandatory, required, or must-have that the candidate does NOT meet.",
            }
          },
          required: ["levelingAnalysis", "skillsScore", "seniorityScore", "domainScore", "goodFitReasons", "badFitReasons", "recommendationReasoning", "keywords", "mustHaveGapCount"],
        },
      },
    }));

    const text = response.text;
    if (!text) throw new Error("No response from AI");

    let evaluation;
    try {
      evaluation = JSON.parse(text);
    } catch (parseError) {
      console.error("Failed to parse AI response:", parseError, "Raw text:", text);
      return res.status(502).json({ error: 'AI returned an invalid response. Please try again.' });
    }

    // Validate required numeric fields are present and in range
    const requiredFields = ['skillsScore', 'seniorityScore', 'domainScore'];
    for (const field of requiredFields) {
      const val = evaluation[field];
      if (typeof val !== 'number' || val < 0 || val > 100) {
        throw new Error(`Invalid evaluation response: '${field}' missing or out of range`);
      }
    }
    if (!Array.isArray(evaluation.goodFitReasons) || !Array.isArray(evaluation.badFitReasons) || !Array.isArray(evaluation.keywords)) {
      throw new Error("Invalid evaluation response: missing required arrays");
    }

    // Compute matchScore and recommendation server-side
    const baseComposite = Math.round(
      (evaluation.skillsScore * 0.4) + (evaluation.seniorityScore * 0.3) + (evaluation.domainScore * 0.3)
    );

    // Must-have penalty: 15% per unmet must-have requirement, capped at 40%
    const rawGaps = Number(evaluation.mustHaveGapCount);
    const mustHaveGapCount = Number.isFinite(rawGaps) && rawGaps > 0 ? Math.floor(rawGaps) : 0;
    let matchScore = baseComposite;
    if (mustHaveGapCount > 0) {
      const penalty = Math.min(mustHaveGapCount * 0.15, 0.4);
      matchScore = Math.round(baseComposite * (1 - penalty));
    }
    const penaltyPoints = baseComposite - matchScore;

    let recommendation: string;
    if (matchScore >= 80) recommendation = "STRONG_FIT";
    else if (matchScore >= 65) recommendation = "GOOD_FIT";
    else if (matchScore >= 45) recommendation = "PARTIAL_FIT";
    else if (matchScore >= 25) recommendation = "WEAK_FIT";
    else recommendation = "DO_NOT_APPLY";

    console.log(JSON.stringify({ event: "request_success", endpoint: "/api/evaluate", duration_ms: Date.now() - startTime, timestamp: new Date().toISOString() }));
    return res.status(200).json({ ...evaluation, matchScore, recommendation, baseComposite, penaltyPoints, mustHaveGapCount });

  } catch (error: any) {
    console.error(JSON.stringify({ event: "request_error", endpoint: "/api/evaluate", duration_ms: Date.now() - startTime, error: String(error), timestamp: new Date().toISOString() }));
    return res.status(500).json({ error: 'Evaluation failed. Please try again.' });
  }
}
