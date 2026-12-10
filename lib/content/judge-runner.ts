// Re-judge stale mechanism groupings across tracked tickers, capped per run.
//
// The cache key is a hash of the pillar's finding-id set, so "stale" is exactly
// "evidence changed since the last judgment". On a quiet day this makes zero
// model calls; after a busy scan it works through the stalest pillars up to the
// cap and catches the rest on the next run. gpt-4o per call — the cap is the
// cost ceiling (cap 8 ≈ low single-digit cents per run at current pricing).

import type { SupabaseClient } from '@supabase/supabase-js';
import { getScoringThesisData } from './scoring-thesis';
import { judgeMechanisms, MECHANISM_MODEL } from './mechanism-judge';
import { evidenceHash, readMechanismCache, writeMechanismCache, scopeKey } from './mechanism-cache';
import type { UsageLedger } from '@/lib/ai/pricing';

/**
 * The hourly score-theses cron runs 13:00-21:00 UTC on weekdays (vercel.json).
 * Re-judging on every one of those runs hit the cap of 8 gpt-4o calls each time,
 * about 72 calls a weekday and the largest OpenAI line item (2026-12-10 audit),
 * because new evidence changes a pillar's hash nearly every hour. Groupings are
 * read by the content pipeline, which runs once a day after the close, so one
 * pass on the last run of the day loses nothing it uses.
 */
export const MECHANISM_REJUDGE_UTC_HOUR = 21;

export function isMechanismRejudgeRun(now: Date): boolean {
  return now.getUTCHours() >= MECHANISM_REJUDGE_UTC_HOUR;
}

export interface RejudgeResult {
  tickers: number;
  pillarsChecked: number;
  judged: number;
  skippedFresh: number;
  errors: string[];
}

export async function rejudgeStaleMechanisms(
  db: SupabaseClient,
  opts: { cap?: number; tickers?: string[]; ledger?: UsageLedger } = {},
): Promise<RejudgeResult> {
  const cap = opts.cap ?? 8;
  const result: RejudgeResult = { tickers: 0, pillarsChecked: 0, judged: 0, skippedFresh: 0, errors: [] };

  let tickers = opts.tickers?.map((t) => t.toUpperCase());
  if (!tickers) {
    const { data } = await db.from('theses').select('ticker').eq('tracked', true);
    tickers = [...new Set((data ?? []).map((t) => String(t.ticker).toUpperCase()))];
  }
  result.tickers = tickers.length;

  for (const ticker of tickers) {
    if (result.judged >= cap) break;
    try {
      const data = await getScoringThesisData(ticker);
      if (!data.pillars.length) continue;
      const cache = await readMechanismCache(db, data.pillars.map((p) => scopeKey(ticker, p.key)));
      for (const p of data.pillars) {
        if (result.judged >= cap) break;
        if (p.catches.length < 2) continue;
        result.pillarsChecked++;
        const key = scopeKey(ticker, p.key);
        const hash = evidenceHash(p.catches.map((c) => c.id));
        if (cache.get(key)?.evidenceHash === hash) {
          result.skippedFresh++;
          continue;
        }
        const judged = await judgeMechanisms(
          p.claim,
          p.breaksIf,
          p.catches.map((c) => ({ id: c.id, title: c.title, excerpt: c.excerpt, dateISO: c.dateISO })),
          MECHANISM_MODEL,
          opts.ledger,
        );
        const ok = await writeMechanismCache(db, key, hash, judged, MECHANISM_MODEL);
        if (!ok) result.errors.push(`${ticker}: cache write failed (migration 058?)`);
        result.judged++;
      }
    } catch (err) {
      result.errors.push(`${ticker}: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  }
  return result;
}
