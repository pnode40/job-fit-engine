// Reads the import file made by career-ops (jobs-bridge.mjs) and turns it into
// Batch list rows. Kept free of React so it can be tested on its own.

export interface ImportedJob {
  title: string;
  company: string;
  location?: string;
  pay?: string;
  url: string;
  text: string;
}

export interface ImportResult {
  jobs: ImportedJob[];
  skippedInvalid: number;
}

const MAX_JD_CHARS = 40_000; // the scoring server rejects anything over 50,000

export function parseImportFile(raw: string): ImportResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("That file is not a job import file (it could not be read).");
  }
  const list = Array.isArray(data) ? data : (data as { jobs?: unknown })?.jobs;
  if (!Array.isArray(list)) throw new Error("That file is not a job import file (no jobs found in it).");

  const jobs: ImportedJob[] = [];
  let skippedInvalid = 0;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  for (const j of list) {
    const title = str(j?.title);
    const text = str(j?.text);
    const url = str(j?.url);
    if (!title || text.length < 100 || !/^https?:\/\//i.test(url)) {
      skippedInvalid++;
      continue;
    }
    jobs.push({ title, company: str(j?.company), location: str(j?.location), pay: str(j?.pay), url, text });
  }
  return { jobs, skippedInvalid };
}

// The scorer only sees this text, so title, company, place and pay go in at the
// top: location and pay deal breakers can only be caught if they are in it.
export function buildJobText(j: ImportedJob): string {
  const head = [
    j.title,
    j.company && `Company: ${j.company}`,
    `Location: ${j.location || "not listed"}`,
    `Pay: ${j.pay || "not posted"}`,
  ].filter(Boolean).join("\n");
  return `${head}\n\n${j.text}`.slice(0, MAX_JD_CHARS);
}

export function rowTitle(j: ImportedJob): string {
  return (j.company ? `${j.title} · ${j.company}` : j.title).slice(0, 120);
}
