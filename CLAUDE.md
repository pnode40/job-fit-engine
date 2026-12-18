# Job Fit Engine: notes for Claude

Owner: Eric. Job seeker, non-technical. Plain answers, no em dashes, ask before anything that costs money or changes his accounts. Push to `main` only after testing and only when he says so. Do not open a PR unless asked.

## What it is
Vite + React app. Vercel functions in `api/` call Gemini. Live site deploys from `main`. Batch list lives in the browser (localStorage `jfe_batch`).

## Vercel
Project `job-fit-engine` (`prj_G7mrnosZinujDCNw7RAq8W4SXVCs`), team `team_4hyH514OXdXiKRrCOYAhlT2K`. Hobby plan keeps runtime logs for 1 hour only: read them right after a run. A changed env var needs a redeploy.

## Env vars (Vercel, never in code)
- `GEMINI_API_KEY`: secret, server only.
- `GEMINI_MODEL`: primary model. Default `gemini-3.5-flash-lite` (about 4s per call).
- `GEMINI_FALLBACK_MODELS`: comma list, optional. Repeating the same model acts as a retry.
- `GEMINI_JUDGE_MODEL`, `ALLOWED_ORIGIN`, `APP_URL`.

## Model rules
- Each call has a 20s limit, 50s total. Slow models time out and burn credit.
- `gemini-2.5-flash` is retired. `gemini-3.8-flash` is too slow. Do not put either in defaults.
- `gemini-helium` needs a thinking level set (default is too slow). Not wired up yet.
- Do not test with live Gemini calls unless Eric agrees. Mock `/api/evaluate`.

## Failures
`api/_errors.ts` sorts failures into `credits`, `spend_cap`, `key`, `bad_model`, `quota`, `rate_limit`, `timeout`, `overloaded`, `bad_output`, `other`. The first four stop a batch. Logs: `request_error` (has `reason`), `model_fallback`, `request_success` (has `models`, `scores`, `duration_ms`). When a batch fails, read runtime logs first and report the `reason` counts.

## Review rules
Short. Say what failed and where (file and line). No style nits.
