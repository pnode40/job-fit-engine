import { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI, Type } from "@google/genai";
import { classifyError } from "./_errors.js";

// Models to try in order. If Google reports a model as overloaded or rate-limited,
// fall through to the next one instead of failing the request.
const MODEL_CHAIN = [
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  ...(process.env.GEMINI_FALLBACK_MODELS || "").split(",").map((m) => m.trim()).filter(Boolean),
];

export function stripDashes(text: string): string {
  return text
    .replace(/^[ \t]*[—–][ \t]*/gm, "")              // dash opening a line
    .replace(/[ \t]*—[ \t]*/g, ", ")                 // any em dash
    .replace(/(\D)[ \t]+–[ \t]+(?=\D)/g, "$1, ")     // spaced en dash between words (keeps 2014–2018)
    .replace(/,\s*,/g, ",")
    .replace(/,\s*([.;:!?])/g, "$1");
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
  console.log(JSON.stringify({ event: "request_start", endpoint: "/api/generate", timestamp: new Date().toISOString() }));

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
    const MAX_CHARS = 50_000;
    if (dossier.length > MAX_CHARS || jobDescription.length > MAX_CHARS) {
      return res.status(400).json({ error: `Input exceeds maximum length of ${MAX_CHARS} characters` });
    }

    const ai = new GoogleGenAI({ apiKey });

    const prompt = `
You are an expert executive recruiter, resume writer, and career coach.
I will provide you with a candidate's Master Dossier and a target Job Description.
Your task is to write an ATS-optimized resume, a tailored cover letter, and an Interview Playbook for this specific job, based ONLY on the candidate's actual experience from the dossier. 
CRITICAL RULE: YOU MUST NOT INVENT, ASSUME, OR HALLUCINATE ANY EXPERIENCE.

Format the output in Markdown.
The resume and cover letter should be formatted to fit two pages total, aligned to the job description based on how the candidate's skills fit.

The Interview Playbook MUST include:
1. 5 highly probable, difficult interview questions based specifically on the intersection of the JD and the candidate's dossier.
2. A "Pivot Strategy" for each question, providing specific talking points and showing how to address any gaps by leveraging the candidate's actual experience.

STRATEGIC ALIGNMENT INSTRUCTIONS:
- Deeply analyze the Job Description for key themes, specific terminology, and scale.
- Mirror the language and keywords of the Job Description in the resume bullets, provided it aligns truthfully with the candidate's dossier. 
- Frame the candidate's impact in terms of scale and scope to match the target role.
- Address potential gaps by elevating transferable skills explicitly found in the dossier.
- Focus strictly on high-leverage outcomes and executive impact rather than listing daily duties or tasks. Use punchy, confident, and concise language.
- Apply the "So What" Test (Claim + Mechanism + Proof): Every bullet point must include concrete proof. Do not write "thin" bullets that make claims without evidence.
- Aggressively extract and feature specific metrics from the dossier (e.g., percentages, dollar amounts, team sizes, adoption metrics). Never leave a metric on the table if it proves a claim.
- DO NOT fabricate numbers or companies. If exact numbers are missing from the dossier, use concrete directional language based strictly on the provided text.

FACT FIDELITY RULES (override every style instruction above):
- Copy every metric exactly as the dossier states it, including what it measures. Keep its subject, denominator, and qualifiers ("about", "average", "first-wave", "within 5 weeks"). Example: if the dossier says "about half of all skill use came from employee-built skills", do NOT write "half of skills were built by employees"; those are different claims.
- Never round, combine, or re-attribute numbers, and never move a number from one role, team, or time period to another.
- Never upgrade a verb beyond the dossier. Managing spend or evaluating platforms is not "administering"; specifying or governing what engineers built is not "building" or "engineering" it; coaching colleagues is not "managing a team". Mirror the JD's wording only for activities the dossier actually shows.
- The JD's duties are not evidence. Before claiming any JD duty (for example "administer enterprise accounts", "manage workspace settings and connectors", "create video content"), find the dossier line that shows the candidate doing it. If there is none, do not claim it in the resume or cover letter, even in softened form; describe the nearest thing the dossier does show in the dossier's own words (for example "govern AI spend, access, and policy"), and list the gap in the Interview Playbook with a pivot.
- If the dossier gives guidance on how to describe the candidate (for example reframes, positioning notes, or claims to avoid), follow it.
- When unsure whether a phrasing is supported, use the dossier's own wording.

WRITING STYLE (resume, cover letter, playbook):
- Never use em dashes or en dashes as punctuation. Use commas, periods, or parentheses.
- Plain causal statements. No rhetorical questions, no exclamation points, no inspirational openers, no humble-bragging.

CRITICAL FORMATTING INSTRUCTIONS FOR RESUME:
You MUST follow this exact Markdown structure for the entire resume to ensure the PDF renderer works correctly:

# [Candidate Name]
[Contact Line 1: email | phone]
[Contact Line 2: location | linkedin]

## PROFESSIONAL SUMMARY
[A high-impact 3-4 sentence summary of qualifications]

## PROFESSIONAL EXPERIENCE

**[Company Name]** | *[Job Title] | [Dates of Employment] | [Location]*
* [Bullet point: role scope, mandate, and scale]
* [Bullet point proving scale/impact]
* [Bullet point proving scale/impact]

**[Company Name 2]** | *[Job Title 2] | [Dates of Employment] | [Location]*
... (continue for all roles, always bullets only — never a prose paragraph after the header line)

## EDUCATION & CERTIFICATIONS
... (list education)

CRITICAL FORMATTING INSTRUCTIONS FOR COVER LETTER:
You MUST follow this exact Markdown structure for the entire cover letter to ensure the PDF renderer works correctly:

# [Candidate Name]
[Contact Line 1: email | phone]
[Contact Line 2: location | linkedin]

**[Date]**

**[Hiring Manager Name or "Hiring Team"]**
[Company Name]

**RE: Application for [Job Title]**

Dear [Hiring Manager Name or "Hiring Team"],

[Paragraph 1: Hook and alignment]

[Paragraph 2: Core competency and proof]

[Paragraph 3: Closing and call to action]

Sincerely,

**[Candidate Name]**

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
        temperature: 0.3,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            resumeMarkdown: {
              type: Type.STRING,
              description: "The generated ATS-optimized resume in Markdown format.",
            },
            coverLetterMarkdown: {
              type: Type.STRING,
              description: "The generated tailored cover letter in Markdown format.",
            },
            interviewPlaybookMarkdown: {
              type: Type.STRING,
              description: "The generated interview playbook in Markdown format, containing 5 mock questions and pivot strategies.",
            },
          },
          required: ["resumeMarkdown", "coverLetterMarkdown", "interviewPlaybookMarkdown"],
        },
      },
    }));

    const text = response.text;
    if (!text) throw new Error("No response from AI");

    let documents;
    try {
      documents = JSON.parse(text);
    } catch (parseError) {
      console.error("Failed to parse AI response:", parseError, "Raw text:", text);
      return res.status(502).json({ error: 'AI returned an invalid response. Please try again.' });
    }

    // Validate all three documents are non-empty strings
    const docFields = ['resumeMarkdown', 'coverLetterMarkdown', 'interviewPlaybookMarkdown'];
    for (const field of docFields) {
      if (typeof documents[field] !== 'string' || !documents[field].trim()) {
        throw new Error(`Invalid generation response: '${field}' missing or empty`);
      }
    }

    // House style: no em dashes, and no spaced en dashes used as em dashes. The model
    // ignores this instruction often enough that it is enforced here.
    for (const field of docFields) {
      documents[field] = stripDashes(documents[field]);
    }

    console.log(JSON.stringify({ event: "request_success", endpoint: "/api/generate", duration_ms: Date.now() - startTime, timestamp: new Date().toISOString() }));
    return res.status(200).json(documents);

  } catch (error: any) {
    const failure = classifyError(error);
    console.error(JSON.stringify({ event: "request_error", endpoint: "/api/generate", reason: failure.reason, duration_ms: Date.now() - startTime, error: String(error).slice(0, 600), timestamp: new Date().toISOString() }));
    return res.status(failure.status).json({ error: failure.reason === "other" ? 'Document generation failed. Please try again.' : failure.message, reason: failure.reason });
  }
}
