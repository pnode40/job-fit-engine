import { useEffect, useRef, useState } from "react";
import { evaluateJobFit, EvalError, FATAL_REASONS, type JobFitEvaluation, type GeneratedDocuments } from "../services/ai";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import { cn } from "../lib/utils";
import { AlertTriangle, ExternalLink, Loader2, Plus, Play, Trash2, RotateCcw, ArrowRight, Upload } from "lucide-react";
import { parseImportFile, buildJobText, rowTitle } from "../lib/importJobs";

type Status = "queued" | "running" | "done" | "error";

export interface BatchItem {
  id: string;
  title: string;
  titleEdited?: boolean;
  url?: string; // link to the original posting (imported jobs)
  seen?: boolean;
  documents?: GeneratedDocuments;
  jd: string;
  status: Status;
  evaluation?: JobFitEvaluation;
  error?: string;
  errorReason?: string;
  quick?: boolean; // scored with a single run; verify to get the 3-run score
}

export const STORAGE_KEY = "jfe_batch";
const CONCURRENCY = 2;
const VERIFY_TOP = 15;
const UNSTABLE_SPREAD = 15;

// LinkedIn copies carry markdown links with very long tracking URLs and UI text.
// Keep the link text, drop bare URLs and LinkedIn chrome lines.
export function cleanJobText(raw: string): string {
  const chrome = /^(apply|save|saved|show all|show match details|tailor my resume|help me stand out|determine your fit and how to stand out|people you can reach out to|get ai-powered advice.*|\*\s*)$/i;
  return raw
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]*)\)/g, "$1")
    .replace(/https?:\/\/\S{60,}/g, "")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => !chrome.test(l.trim().replace(/^[*•-]\s+/, "")))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function guessTitle(text: string): string {
  const first = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) || "Untitled job";
  return first.replace(/^about the job$/i, "Untitled job").replace(/^job title:\s*/i, "").slice(0, 90);
}

export function loadItems(): BatchItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const items = JSON.parse(raw) as BatchItem[];
    // Anything that was mid-run when the page closed goes back to the queue.
    return items.map((i) => (i.status === "running" ? { ...i, status: "queued" } : i));
  } catch {
    return [];
  }
}

// Called from a job's own tab: store generated materials on that job without
// touching anything else in the list.
export function saveDocumentsForJob(id: string, documents: GeneratedDocuments): void {
  try {
    const items = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]") as BatchItem[];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items.map((i) => (i.id === id ? { ...i, documents } : i))));
  } catch { /* storage full or unavailable */ }
}

const VERDICT: Record<string, { label: string; cls: string }> = {
  STRONG_FIT: { label: "Strong", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  GOOD_FIT: { label: "Good", cls: "bg-blue-500/15 text-blue-300 border-blue-500/30" },
  PARTIAL_FIT: { label: "Partial", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  WEAK_FIT: { label: "Weak", cls: "bg-zinc-500/15 text-zinc-400 border-zinc-500/30" },
  DO_NOT_APPLY: { label: "Skip", cls: "bg-red-500/15 text-red-300 border-red-500/30" },
};

interface BatchViewProps {
  dossierContent: string;
  onOpen: (id: string) => void;
  onBack: () => void;
}

export function BatchView({ dossierContent, onOpen, onBack }: BatchViewProps) {
  const [items, setItems] = useState<BatchItem[]>(loadItems);
  const [draft, setDraft] = useState("");
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<{ ok: boolean; text: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  // Save the list, keeping materials that a job tab stored in the meantime.
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]") as BatchItem[];
      const docs = new Map(stored.filter((i) => i.documents).map((i) => [i.id, i.documents]));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items.map((i) => (i.documents || !docs.has(i.id) ? i : { ...i, documents: docs.get(i.id) }))));
    } catch { /* storage full or unavailable */ }
  }, [items]);

  // Pick up materials generated in other tabs.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY || !e.newValue) return;
      try {
        const stored = JSON.parse(e.newValue) as BatchItem[];
        const docs = new Map(stored.filter((i) => i.documents).map((i) => [i.id, i.documents]));
        setItems((prev) => prev.map((i) => (!i.documents && docs.has(i.id) ? { ...i, documents: docs.get(i.id) } : i)));
      } catch { /* ignore malformed */ }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = (id: string, patch: Partial<BatchItem>) =>
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));

  const addDraft = () => {
    const jd = cleanJobText(draft);
    if (jd.length < 100) return;
    setItems((prev) => [...prev, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, title: guessTitle(jd), jd, status: "queued" }]);
    setDraft("");
  };

  // Load a file made by career-ops. Each job becomes a queued row that keeps its posting link.
  const importFile = async (file: File) => {
    try {
      const { jobs, skippedInvalid } = parseImportFile(await file.text());
      const have = new Set(itemsRef.current.map((i) => i.url).filter(Boolean));
      const fresh = jobs.filter((j) => !have.has(j.url) && have.add(j.url));
      const stamp = Date.now();
      setItems((prev) => [
        ...prev,
        ...fresh.map((j, n) => ({
          id: `${stamp}-${n}-${Math.random().toString(36).slice(2, 7)}`,
          title: rowTitle(j),
          url: j.url,
          jd: buildJobText(j),
          status: "queued" as Status,
        })),
      ]);
      const dupes = jobs.length - fresh.length;
      const parts = [`Added ${fresh.length} job${fresh.length === 1 ? "" : "s"}`];
      if (dupes) parts.push(`${dupes} already in your list`);
      if (skippedInvalid) parts.push(`${skippedInvalid} skipped (incomplete)`);
      setImportNote({ ok: true, text: parts.join(", ") + "." });
    } catch (e) {
      setImportNote({ ok: false, text: e instanceof Error ? e.message : String(e) });
    }
  };

  // Quick screen scores each queued job once. Verify re-scores the shortlist with 3 runs.
  // Billing, key and model-name failures stop the whole run: the next job would fail the same way.
  const runTasks = async (pick: () => BatchItem | undefined, runs: 1 | 3) => {
    if (running || !dossierContent) return;
    setRunning(true);
    setPaused(null);
    let stop = false;
    const worker = async () => {
      while (!stop) {
        const next = pick();
        if (!next) return;
        const before = next;
        // Claim it synchronously so the other worker skips it.
        itemsRef.current = itemsRef.current.map((i) => (i.id === next.id ? { ...i, status: "running" } : i));
        update(next.id, { status: "running", error: undefined, errorReason: undefined });
        try {
          const evaluation = await evaluateJobFit(dossierContent, next.jd, runs);
          const named = [evaluation.jobTitle, evaluation.company].map((x) => (x || "").trim()).filter(Boolean).join(" · ");
          const edited = itemsRef.current.find((i) => i.id === next.id)?.titleEdited;
          update(next.id, { status: "done", evaluation, quick: runs === 1, seen: false, ...(named && !edited ? { title: named.slice(0, 120) } : {}) });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          const reason = e instanceof EvalError ? e.reason : undefined;
          if (runs === 3 && before.evaluation) {
            // Keep the quick score; just note that verifying failed.
            update(next.id, { status: "done", evaluation: before.evaluation, quick: true, error: message, errorReason: reason });
          } else if (reason && FATAL_REASONS.includes(reason)) {
            // Put it back in the queue and stop everything.
            update(next.id, { status: "queued", error: message, errorReason: reason });
            stop = true;
            setPaused(message);
          } else {
            update(next.id, { status: "error", error: message, errorReason: reason });
          }
          if (stop) itemsRef.current = itemsRef.current.map((i) => (i.id === next.id ? { ...i, status: "queued" } : i));
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    setRunning(false);
  };

  const runQueue = () => runTasks(() => itemsRef.current.find((i) => i.status === "queued"), 1);

  const verifyTop = () => {
    const todo = new Set(
      itemsRef.current
        .filter((i) => i.status === "done" && i.quick && i.evaluation)
        .sort((a, b) => (b.evaluation?.matchScore ?? 0) - (a.evaluation?.matchScore ?? 0))
        .slice(0, VERIFY_TOP)
        .map((i) => i.id)
    );
    return runTasks(() => {
      const next = itemsRef.current.find((i) => todo.has(i.id) && i.status === "done");
      if (next) todo.delete(next.id);
      return next;
    }, 3);
  };

  const retryFailed = () => setItems((prev) => prev.map((i) => (i.status === "error" ? { ...i, status: "queued", error: undefined, errorReason: undefined } : i)));

  const queued = items.filter((i) => i.status === "queued").length;
  const done = items.filter((i) => i.status === "done");
  const failed = items.filter((i) => i.status === "error").length;
  const unverified = items.filter((i) => i.status === "done" && i.quick).length;
  // Unscored jobs (new, scoring, failed) first, newest on top; then scored jobs by score.
  const ranked = [
    ...items.filter((i) => i.status !== "done").reverse(),
    ...items.filter((i) => i.status === "done").sort((a, b) => (b.evaluation?.matchScore ?? 0) - (a.evaluation?.matchScore ?? 0)),
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-3xl font-extrabold text-white tracking-tight">Batch Fit Check</h2>
        <p className="text-zinc-400 mt-2 text-lg">
          Paste one job at a time and add it to the list. Score them all at once, then open the best ones.
        </p>
      </div>

      <div className="bg-zinc-900/40 border border-zinc-800/50 rounded-2xl p-6 space-y-3">
        <Textarea
          placeholder="Paste a full job posting (LinkedIn copy is fine; links and buttons are stripped)..."
          className="min-h-[160px] bg-zinc-950/80 border-0 ring-1 ring-zinc-800 text-zinc-300 text-sm p-4"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="flex flex-wrap gap-3 justify-between items-center">
          <div className="flex gap-1">
            <Button variant="ghost" onClick={onBack} className="text-zinc-400 hover:text-white">Single job mode</Button>
            <Button variant="ghost" onClick={() => fileInput.current?.click()} className="text-zinc-400 hover:text-white">
              <Upload className="w-4 h-4 mr-1" /> Import jobs
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              className="hidden"
              aria-label="Import jobs file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) importFile(f);
              }}
            />
          </div>
          <div className="flex gap-3">
            <Button variant="outline" className="bg-transparent border-zinc-600 text-zinc-100 hover:bg-zinc-800 hover:text-white disabled:opacity-100 disabled:border-zinc-800 disabled:text-zinc-500" onClick={addDraft} disabled={cleanJobText(draft).length < 100}>
              <Plus className="w-4 h-4 mr-1" /> Add to list
            </Button>
            <Button
              onClick={runQueue}
              disabled={running || queued === 0 || !dossierContent}
              className="bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-100 disabled:bg-zinc-900 disabled:text-zinc-500"
            >
              {running ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Play className="w-4 h-4 mr-1" />}
              {running ? "Scoring..." : `Quick score ${queued} job${queued === 1 ? "" : "s"}`}
            </Button>
            <Button variant="outline" className="bg-transparent border-zinc-600 text-zinc-100 hover:bg-zinc-800 hover:text-white disabled:opacity-100 disabled:border-zinc-800 disabled:text-zinc-500" onClick={verifyTop} disabled={running || unverified === 0 || !dossierContent}>
              Verify top {Math.min(VERIFY_TOP, unverified)}
            </Button>
          </div>
        </div>
        {importNote && <p className={cn("text-xs", importNote.ok ? "text-emerald-400" : "text-red-400")} role="status">{importNote.text}</p>}
        {paused && (
          <p className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-lg p-3" role="alert">
            Scoring paused. {paused} The remaining jobs are still queued.
          </p>
        )}
        {!dossierContent && <p className="text-xs text-amber-400">Add your dossier in the Vault first.</p>}
      </div>

      {items.length > 0 && (
        <div className="bg-zinc-900/40 border border-zinc-800/50 rounded-2xl divide-y divide-zinc-800/60">
          <div className="flex justify-between items-center px-4 py-3 text-xs text-zinc-500">
            <span>{items.length} job{items.length === 1 ? "" : "s"} · {done.length} scored · new jobs on top, then ranked by score</span>
            {failed > 0 && (
              <button className="text-blue-300 hover:text-white disabled:opacity-40" disabled={running} onClick={retryFailed}>
                Retry {failed} failed
              </button>
            )}
            <button
              className="hover:text-red-400 disabled:opacity-40"
              disabled={running}
              onClick={() => setItems([])}
            >
              Clear all
            </button>
          </div>
          {ranked.map((item) => {
            const ev = item.evaluation;
            const v = ev ? VERDICT[ev.recommendation] : undefined;
            const warnings = (ev?.preferenceConflicts?.length ?? 0) + (ev?.aboveRoleLevel ? 1 : 0);
            return (
              <div key={item.id} className={cn("px-4 py-3 flex items-center gap-3 transition-colors", item.status === "done" && item.seen === false && "bg-blue-500/[0.07]")}>
                <div className="w-14 text-center shrink-0">
                  {item.status === "done" && ev && <span className="text-2xl font-bold text-white">{ev.matchScore}</span>}
                  {item.status === "running" && <Loader2 className="w-5 h-5 mx-auto animate-spin text-blue-400" />}
                  {item.status === "queued" && <span className="text-xs text-zinc-600">queued</span>}
                  {item.status === "error" && <span className="text-xs text-red-400">failed</span>}
                </div>
                <div className="flex-1 min-w-0">
                  <input
                    className="w-full bg-transparent text-sm text-zinc-200 font-medium outline-none focus:text-white truncate"
                    value={item.title}
                    onChange={(e) => update(item.id, { title: e.target.value, titleEdited: true })}
                    aria-label="Job title"
                  />
                  <div className="flex flex-wrap items-center gap-2 mt-1">
                    {item.status === "done" && item.seen === false && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500 text-white font-semibold">New</span>
                    )}
                    {v && <span className={cn("text-[10px] px-2 py-0.5 rounded-full border font-semibold", v.cls)}>{v.label}</span>}
                    {ev?.runScores && ev.runScores.length > 1 && (
                      <span className="text-[10px] font-mono text-zinc-600">{ev.runScores.join(" / ")}</span>
                    )}
                    {item.quick && <span className="text-[10px] px-2 py-0.5 rounded-full border border-zinc-700 text-zinc-400" title="Scored once. Use Verify to run the 3-run check.">1 run</span>}
                    {ev?.runScores && ev.runScores.length > 1 && Math.max(...ev.runScores) - Math.min(...ev.runScores) >= UNSTABLE_SPREAD && (
                      <span className="text-[10px] px-2 py-0.5 rounded-full border border-amber-500/30 text-amber-300" title="The 3 runs disagreed by 15 points or more. Treat this score as rough.">Unstable</span>
                    )}
                    {warnings > 0 && (
                      <span className="text-[10px] text-amber-400 flex items-center gap-1" title={ev?.preferenceConflicts?.join("\n")}>
                        <AlertTriangle className="w-3 h-3" /> {warnings} warning{warnings === 1 ? "" : "s"}
                      </span>
                    )}
                    {item.error && (item.status === "error" || item.status === "done") && <span className="text-[10px] text-red-400">{item.status === "done" ? "Verify failed: " : ""}{item.error}</span>}
                    {item.documents && <span className="text-[10px] text-emerald-400">Resume & letter saved</span>}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {item.url && (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-zinc-400 hover:text-white px-2 py-1"
                    >
                      Posting <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  {item.status === "done" && ev && (
                    <Button size="sm" variant="ghost" className="text-blue-300 hover:text-white" onClick={() => { update(item.id, { seen: true }); onOpen(item.id); }}>
                      Open <ArrowRight className="w-3 h-3 ml-1" />
                    </Button>
                  )}
                  {item.status === "error" && (
                    <Button size="sm" variant="ghost" className="text-zinc-400" disabled={running} onClick={() => update(item.id, { status: "queued" })}>
                      <RotateCcw className="w-3 h-3" />
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-zinc-600 hover:text-red-400"
                    disabled={item.status === "running"}
                    onClick={() => setItems((prev) => prev.filter((i) => i.id !== item.id))}
                    aria-label="Remove"
                  >
                    <Trash2 className="w-3 h-3" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
