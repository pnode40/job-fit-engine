# Job Fit Engine

Scores a job description against your master dossier (skills, seniority, domain), then generates a tailored resume, cover letter, and interview playbook. React + Vite frontend, serverless API routes in `api/` that call Gemini.

## Run locally

Prerequisite: Node 20+.

1. `npm install`
2. `cp .env.example .env` and set `GEMINI_API_KEY`
3. `npm run dev`
4. Open http://localhost:3000

## Deploy

Deploys to Vercel as is (`vercel.json`). Set `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`) in the project's environment variables.

## Scripts

- `npm run dev`: Express server with the API routes plus Vite dev middleware
- `npm run build`: production build to `dist/`
- `npm run lint`: TypeScript type check
