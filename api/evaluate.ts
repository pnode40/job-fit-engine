import { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI, Type } from "@google/genai";
import { ClassifiedError, bestFailure, classifyError } from "./_errors.js";

// Models to try in order. If Google reports a model as overloaded or rate-limited,
// fall through to the next one instead of failing the request.
// Set GEMINI_MODEL and (optionally) GEMINI_FALLBACK_MODELS in Vercel. There is no built-in
// backup list: names baked in here went stale (one was retired, one was too slow).
const MODEL_CHAIN = [
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  ...(process.env.GEMINI_FALLBACK_MODELS || "").split(",").map((m) => m.trim()).filter(Boolean),
];

// Give each model at most 20s, and the whole chain 50s (functions are capped at 60s).
// A stalled model is aborted and the next one is tried.
const PER_MODEL_TIMEOUT_MS = 20_000;
const TOTAL_BUDGET_MS = 50_000;

async function generateWithFallback<T>(call: (model: string, signal: AbortSignal) => Promise<T>): Promise<{ value: T; model: string }> {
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
      return { value: await Promise.race([call(model, controller.signal), timeout]), model };
    } catch (error) {
      lastError = error;
      const failure = classifyError(error);
      if (!failure.transient) throw error;
      console.warn(JSON.stringify({ event: "model_fallback", model, reason: failure.reason, error: String(error).slice(0, 200) }));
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
    const { dossier, jobDescription, runs: runsWanted } = req.body || {};
    // 1 run for a quick screen, 3 runs (the default) for the full check.
    const runCount = runsWanted === 1 ? 1 : 3;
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
5. CALIBRATE FOR SENIORITY & SCALE: You must aggressively evaluate the career level, scope of responsibility, and implicit compensation band of the Job Description against the candidate's actual track record. Keyword matches do not equal level matches. If the scale of the role (e.g. Director/VP $250K+) far exceeds the candidate's demonstrated scope, penalize seniorityScore proportionally to the gap in scope and responsibility and explain why. seniorityScore measures ONLY whether the candidate is senior enough for the role. If the role sits BELOW the candidate's demonstrated level (smaller scope, junior title, or a pay band well under the candidate's track record), do NOT lower seniorityScore for that: set aboveRoleLevel to true and explain the mismatch in levelingAnalysis.
6. DIMENSIONAL SCORING: Provide three separate dimensional scores (0-100 each):
   - skillsScore: How well the candidate's hard skills, tools, and methodologies match the JD's explicit technical requirements.
   - seniorityScore: How well the candidate's demonstrated career level, scope of responsibility, and organizational scale matches the target role's expectations.
   - domainScore: How well the candidate's industry vertical, functional expertise, and domain knowledge aligns with the target role's context.
7. EXPLICIT DISQUALIFIER RULE (HARD WALL — overrides Rule 8): When a JD explicitly states that a specific tool, platform, credential, or type of experience "does not qualify," "does not count," "is not sufficient," or uses equivalent disqualifying language for a given requirement, you MUST treat the candidate's possession of that exact thing as contributing ZERO credit toward that requirement. This is a non-negotiable hard wall. The JD author has already made the adjacency judgment and ruled it out — you may not second-guess it. Do not award partial credit for explicitly disqualified items. Each such disqualified must-have MUST appear in mustHaveRequirements with status "missing" and be listed as a badFitReason. Example: A JD that says "Must have: corporate LMS experience (Cornerstone, SAP SuccessFactors, Workday Learning). K-12 platforms such as Canvas LMS, Google Classroom, and Nearpod do not qualify" means a candidate whose only LMS experience is Canvas LMS has a must-have gap — full stop, zero partial credit.
8. MUST-HAVE REQUIREMENTS LIST: List in mustHaveRequirements every requirement the JD explicitly marks as required, mandatory, must-have, or a minimum qualification. Do NOT include anything marked preferred, nice to have, a plus, bonus, or "not required". For each item give a status: "met" (clearly demonstrated in the dossier), "partial" (adjacent experience per Rule 9), or "missing" (not demonstrated, or blocked by Rule 7), and a one-sentence evidence note naming the dossier item or the gap. Do not count them; the system computes the penalty from this list.
9. TRANSFERABLE SKILLS & ADJACENT EXPERIENCE: When a candidate lacks a specific requirement but has demonstrably adjacent experience, evaluate whether that experience reasonably bridges the gap. For example: K-12 curriculum design is relevant (not equivalent) to corporate instructional design. Quota-carrying B2B sales is relevant (not equivalent) to sales enablement. Score adjacent experience as partial credit — above zero but below what direct experience would receive. The exact score should reflect how strong the transfer logic is for the specific case. However, if the candidate's entire background is in an unrelated field with no demonstrable connection to the target role's core function, this logic does not apply — score based on actual evidence only. Important: Even when a JD explicitly welcomes career pivots or prefers adjacent backgrounds, a candidate making their first move into a new functional role — with no prior job title, formal program, or measurable output in that function — should receive dimensional scores that reflect the actual gap, not the JD's hiring intent. A JD that says it 'prefers' or 'welcomes' pivot candidates is describing hiring intent, not a waiver of the experience gap. Adjacent experience reduces the gap; it does not eliminate it. This rule does NOT apply to items that were explicitly disqualified by Rule 7.
10. SCORE CAPABILITY ONLY: You are judging whether the candidate is qualified, not whether they want the job. Ignore the candidate's personal preferences and deal breakers (contract vs. permanent, location, relocation, remote or hybrid, travel, pay, benefits, company culture) when scoring and when building mustHaveRequirements and badFitReasons. Likewise, the JD's own logistics are not qualifications, even when the JD lists them under requirements: work location, being local, onsite or in-person days, hybrid or remote terms, travel percentage or "ability to travel", relocation, pay range, contract or W2 status, and benefits. Never put these in mustHaveRequirements. Report every such conflict between the JD and the candidate's stated preferences in preferenceConflicts instead, one short sentence each. Never let them change a score.
11. PREFERENCE CONFLICTS ARE FOR REAL PROBLEMS ONLY: Check each of the candidate's stated deal breakers and must-haves against the JD. (a) Add an entry only when the JD actually violates one, judged by the candidate's exact rule (for example, hybrid in the candidate's acceptable metro area is NOT a conflict; a salary range whose top reaches the candidate's floor is NOT a conflict). Never add entries that say something matches, aligns with, meets, or is acceptable under the candidate's preferences. (b) Do not report things the JD leaves out; the system checks for missing salary and health insurance itself.

Candidate Dossier:
${dossier}

Job Description:
${jobDescription}
`;

    const runOnce = async () => {
    const { value: response, model: usedModel } = await generateWithFallback((model, signal) => ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        abortSignal: signal,
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            jobTitle: {
              type: Type.STRING,
              description: "The job title exactly as the JD states it. Empty string if the JD gives none.",
            },
            company: {
              type: Type.STRING,
              description: "The hiring company's name as the JD states it (the end client if a recruiter posted it and names the client). Empty string if not stated.",
            },
            levelingAnalysis: {
              type: Type.STRING,
              description: "A strict analysis comparing the seniority, scale, and expected trajectory of the target role against the candidate's actual footprint. Must define the 'gap' if one exists, in either direction.",
            },
            mustHaveRequirements: {
              type: Type.ARRAY,
              description: "Every requirement the JD explicitly marks as required, mandatory, must-have, or minimum. Never preferred or nice-to-have items, and never logistics such as location, travel, pay, or employment type.",
              items: {
                type: Type.OBJECT,
                properties: {
                  requirement: { type: Type.STRING, description: "The requirement as stated in the JD." },
                  status: { type: Type.STRING, enum: ["met", "partial", "missing"], description: "met, partial (adjacent experience), or missing." },
                  evidence: { type: Type.STRING, description: "One sentence naming the dossier evidence or the gap." },
                },
                required: ["requirement", "status", "evidence"],
                propertyOrdering: ["requirement", "status", "evidence"],
              },
            },
            goodFitReasons: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Reasons why the candidate is a good fit for the role based on their dossier.",
            },
            badFitReasons: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Capability gaps only. Never preferences or deal breakers.",
            },
            preferenceConflicts: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: "Only real violations of the candidate's stated deal breakers or must-haves, judged by the candidate's exact rule. Never list matches, acceptable items, or things the JD leaves out. Empty if none. Never scored.",
            },
            aboveRoleLevel: {
              type: Type.BOOLEAN,
              description: "True if the role sits clearly below the candidate's demonstrated level (overqualified).",
            },
            skillsScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing how well the candidate's hard skills, tools, and methodologies match the JD's explicit technical requirements.",
            },
            seniorityScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing whether the candidate is senior enough for the role. Not lowered for overqualification.",
            },
            domainScore: {
              type: Type.INTEGER,
              description: "A score from 0 to 100 representing how well the candidate's industry vertical, functional expertise, and domain knowledge aligns with the target role's context.",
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
          },
          required: ["jobTitle", "company", "levelingAnalysis", "mustHaveRequirements", "goodFitReasons", "badFitReasons", "preferenceConflicts", "aboveRoleLevel", "skillsScore", "seniorityScore", "domainScore", "recommendationReasoning", "keywords"],
          propertyOrdering: ["jobTitle", "company", "levelingAnalysis", "mustHaveRequirements", "goodFitReasons", "badFitReasons", "preferenceConflicts", "aboveRoleLevel", "skillsScore", "seniorityScore", "domainScore", "recommendationReasoning", "keywords"],
        },
      },
    }));

    const text = response.text;
    if (!text) throw new Error("No response from AI");

    let evaluation;
    try {
      evaluation = JSON.parse(text);
    } catch (parseError) {
      console.error("Failed to parse AI response:", parseError, "Raw text:", text.slice(0, 500));
      throw new Error("AI returned invalid JSON");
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

    // Must-have penalty, counted here from the list (never trusted as a bare number):
    // missing = 1 gap; partial costs nothing here (adjacent experience is
    // already reflected in the dimension scores); 15% per gap, capped at 40%.
    // Safety net: logistics (travel, location, onsite, contract type, pay) are never qualifications.
    // If the model lists one anyway, move it to preferenceConflicts instead of counting it.
    const LOGISTICS = /\d+\s*%\s*(of\s*)?travel|travel[^.]{0,20}\d+\s*%|ability to travel|willing(ness)? to travel|travel (is )?required|\brelocat|\bon-?site\b|\bin[- ]person\b|\blocal to\b|\blocal (candidates|consultants|only)\b|\bhybrid (schedule|role|position|work|\(|\d)|\bremote (only|position|role|work)\b|\bW-?2\b|\bcontract (role|position|basis|only)\b|\bpay (range|rate)\b|\bsalary\b/i;
    const listed = (Array.isArray(evaluation.mustHaveRequirements) ? evaluation.mustHaveRequirements : [])
      .filter((r: any) => r && typeof r.requirement === 'string' && ['met', 'partial', 'missing'].includes(r.status));
    const mustHaveRequirements = listed.filter((r: any) => !LOGISTICS.test(r.requirement));
    const movedLogistics = listed
      .filter((r: any) => LOGISTICS.test(r.requirement) && r.status !== 'met')
      .map((r: any) => `Job requires: ${r.requirement}`);
    const mustHaveGapCount = mustHaveRequirements.reduce(
      (n: number, r: any) => n + (r.status === 'missing' ? 1 : 0), 0);
    let matchScore = baseComposite;
    if (mustHaveGapCount > 0) {
      const penalty = Math.min(mustHaveGapCount * 0.15, 0.4);
      matchScore = Math.round(baseComposite * (1 - penalty));
    }
    const penaltyPoints = baseComposite - matchScore;

    // One scale for both the verdict and the screen tier.
    let recommendation: string;
    let tier: 1 | 2 | 3 | 4;
    if (matchScore >= 90) { recommendation = "STRONG_FIT"; tier = 1; }
    else if (matchScore >= 80) { recommendation = "GOOD_FIT"; tier = 2; }
    else if (matchScore >= 70) { recommendation = "PARTIAL_FIT"; tier = 3; }
    else if (matchScore >= 25) { recommendation = "WEAK_FIT"; tier = 4; }
    else { recommendation = "DO_NOT_APPLY"; tier = 4; }

    const preferenceConflicts = [
      ...(Array.isArray(evaluation.preferenceConflicts) ? evaluation.preferenceConflicts.filter((c: unknown) => typeof c === 'string') : []),
      ...movedLogistics,
    ];
    const aboveRoleLevel = evaluation.aboveRoleLevel === true;

    return { ...evaluation, matchScore, recommendation, tier, baseComposite, penaltyPoints, mustHaveGapCount, mustHaveRequirements, preferenceConflicts, aboveRoleLevel, model: usedModel };
    };

    // Triple check: the model's scores drift run to run, so evaluate 3 times in
    // parallel and report the run with the middle score (with 2 successes, the lower).
    // A quick screen (runs: 1) uses a single run.
    const settled = await Promise.allSettled(Array.from({ length: runCount }, () => runOnce()));
    const runs = settled
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof runOnce>>> => r.status === 'fulfilled')
      .map((r) => r.value)
      .sort((x, y) => x.matchScore - y.matchScore);
    if (runs.length === 0) {
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason);
      throw new ClassifiedError(bestFailure(rejected));
    }
    const chosen = runs.length === 3 ? runs[1] : runs[0];

    // Warnings vary between runs too: add any warning from another run that
    // raises a topic the chosen run missed (pay, term/contract, location, travel, benefits).
    const TOPICS: RegExp[] = [/salary|pay|compensation|\$\d/i, /contract|\bterm\b|fixed-term|staffing|agency|permanent|temporary/i,
      /location|hybrid|on-?site|in-person|relocat|based in|east coast|region/i, /travel/i, /benefit|insurance/i];
    const topicsOf = (c: string) => TOPICS.map((t, i) => (t.test(c) ? i : -1)).filter((i) => i >= 0);
    const covered = new Set(chosen.preferenceConflicts.flatMap(topicsOf));
    const preferenceConflicts = [...chosen.preferenceConflicts];
    for (const run of runs) {
      if (run === chosen) continue;
      for (const c of run.preferenceConflicts) {
        const t = topicsOf(c);
        if (t.length > 0 && t.some((i) => !covered.has(i))) {
          preferenceConflicts.push(c);
          t.forEach((i) => covered.add(i));
        }
      }
    }
    const aboveRoleLevel = runs.filter((r) => r.aboveRoleLevel).length * 2 > runs.length;

    // Drop entries that only say something matches or is acceptable, and the model's own
    // "not stated" guesses; missing salary and health insurance are checked here instead,
    // in plain text, and only when the dossier says the candidate cares about them.
    const SAYS_OK = /\b(matches|aligns? with|meets|is acceptable|acceptable under|satisf(y|ies))\b/i;
    const SAYS_PROBLEM = /\b(conflicts?|below|under|exceeds?|outside|violat|not (remote|permanent|allowed|acceptable)|requires? (on-?site|in-person|relocation|travel))\b/i;
    const cleaned = preferenceConflicts.filter((c) => !/^\s*not stated/i.test(c) && !(SAYS_OK.test(c) && !SAYS_PROBLEM.test(c)));
    const jdText = jobDescription.toLowerCase();
    const dossierText = dossier.toLowerCase();
    if (/pay floor|salary floor|minimum (base|salary)|\$\s?\d{2,3}k\s*(base|floor)/.test(dossierText)
        && !/\$\s?\d{2,3}(,\d{3}|k)|\d{2,3},\d{3}\s*(-|to|–)|salary range|pay range|compensation range/.test(jdText)) {
      cleaned.push("Not stated: salary. Confirm before applying.");
    }
    if (/health (benefits|insurance)|medical insurance/.test(dossierText)
        && !/medical|health (insurance|care|coverage|plan|benefit)|healthcare/.test(jdText)) {
      cleaned.push("Not stated: health insurance. Confirm before applying.");
    }

    console.log(JSON.stringify({ event: "request_success", endpoint: "/api/evaluate", runs: runs.length, models: runs.map((r) => r.model), scores: runs.map((r) => r.matchScore), duration_ms: Date.now() - startTime, timestamp: new Date().toISOString() }));
    return res.status(200).json({ ...chosen, preferenceConflicts: cleaned, aboveRoleLevel, runScores: runs.map((r) => r.matchScore) });

  } catch (error: any) {
    const failure = error instanceof ClassifiedError ? error.failure : classifyError(error);
    console.error(JSON.stringify({ event: "request_error", endpoint: "/api/evaluate", reason: failure.reason, duration_ms: Date.now() - startTime, error: String(error).slice(0, 600), timestamp: new Date().toISOString() }));
    return res.status(failure.status).json({ error: failure.message, reason: failure.reason });
  }
}
