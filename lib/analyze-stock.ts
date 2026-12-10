/**
 * Server-side stock analysis with Supabase caching.
 * Used by both the public /analyze/[ticker] page and the dashboard chat API.
 * Cache TTL is market-hours-aware: 30 min during US equity market hours
 * (9:30am–4:00pm ET, Mon–Fri), 24 hr off-hours and weekends.
 */

import { cache } from 'react';
import { parseResearchTicker } from '@/lib/research-ticker';
import { fence, INJECTION_GUARD } from '@/lib/prompt-safety';
import { verifyNumbers, describeCheck } from '@/lib/number-verify';
import { logFigureCheck } from '@/lib/figure-log';
import { createServiceClient } from '@/lib/supabase/server';
import { getFullTickerData, type TickerData } from '@/lib/financial-data';
import OpenAI from 'openai';
import type { StockAnalysis } from '@/components/analysis/types';
import { NO_ADVICE_GUARDRAIL } from '@/lib/ai-guardrail';
import { isAnalyzableTicker } from '@/lib/valid-tickers';
import { canGenerateAnon } from '@/lib/analyze-rate-limit';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

/** Methodology version — bump when the analysis pipeline changes materially. */
// Bare number — display sites prepend their own "v" (a 'v' here rendered "vv1.0").
const METHODOLOGY_VERSION = '1.0';
const DATA_SOURCES = ['finazon.io', 'sec-edgar', 'nasdaq-rss', 'yahoo-finance-rss'];

/**
 * Cache TTL depends on US equity market hours (9:30am–4:00pm ET, Mon–Fri).
 * YMYL finance content must not be hours stale.
 *
 * Tightened from the previous (30min market / 24h off-hours) values to:
 *   - Market hours:  4 hr (was 15 min; cut 2026-12-10 for OpenAI cost)
 *   - Off-hours:     4 hr   — catches earnings releases, after-hours moves,
 *                            8-K filings, pre-market activity
 *
 * These are fallback TTLs for tickers NOT in the popular list. Tickers in
 * lib/popular-tickers.ts (top 50) are proactively refreshed by
 * /api/cron/refresh-tickers on a schedule and rarely hit the TTL fallback.
 *
 * Long-tail tickers refresh on the first visit after the TTL expires —
 * the visitor pays a ~5-15 second wait while Finnhub + OpenAI run, then
 * subsequent visitors get the cached result for the next 4h.
 */
function getCacheTtlMs(): number {
  const now = new Date();
  // Convert to ET regardless of server timezone
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.getDay(); // 0=Sun, 6=Sat
  const hour = et.getHours();
  const minute = et.getMinutes();
  const minutesSinceMidnight = hour * 60 + minute;

  const isWeekday = day >= 1 && day <= 5;
  const marketOpen = 9 * 60 + 30; // 9:30am ET
  const marketClose = 16 * 60;    // 4:00pm ET
  const isMarketHours = isWeekday && minutesSinceMidnight >= marketOpen && minutesSinceMidnight < marketClose;

  return isMarketHours
    ? 4 * 60 * 60 * 1000    // 4 hr during market hours too: 15 min regenerated the same ticker ~26 times a day (OpenAI cost)
    : 4 * 60 * 60 * 1000;   // 4 hr off-hours
}

export interface CachedAnalysisResult {
  analysis: StockAnalysis;
  computedAt: string; // ISO timestamp
  dataSources: string[];
  methodologyVersion: string;
}

// ── Check cache ──

/** `ignoreTtl` returns the newest row at any age. Used only as a fallback when we are
 *  REFUSED permission to regenerate (cost guard, rate limiter, generation failure).
 *  A stale analysis with an honest computedAt beats a 404 on an indexed URL. */
async function getCachedAnalysis(ticker: string, opts?: { ignoreTtl?: boolean }): Promise<CachedAnalysisResult | null> {
  try {
    const supabase = await createServiceClient();
    const cutoff = new Date(Date.now() - getCacheTtlMs()).toISOString();

    let query = supabase
      .from('analysis_cache')
      .select('analysis_json, created_at, data_sources, methodology_version')
      .eq('ticker', ticker.toUpperCase());
    if (!opts?.ignoreTtl) query = query.gte('created_at', cutoff);

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !data) return null;
    return {
      analysis: data.analysis_json as StockAnalysis,
      computedAt: data.created_at,
      dataSources: (data.data_sources as string[]) || DATA_SOURCES,
      methodologyVersion: ((data.methodology_version as string) || METHODOLOGY_VERSION).replace(/^v/, ''),
    };
  } catch {
    return null;
  }
}

async function setCachedAnalysis(ticker: string, analysis: StockAnalysis): Promise<string> {
  const computedAt = new Date().toISOString();
  try {
    const supabase = await createServiceClient();
    await supabase
      .from('analysis_cache')
      .upsert(
        {
          ticker: ticker.toUpperCase(),
          analysis_json: analysis,
          created_at: computedAt,
          data_sources: DATA_SOURCES,
          methodology_version: METHODOLOGY_VERSION,
        },
        { onConflict: 'ticker' }
      );
  } catch (error) {
    console.error('Failed to cache analysis:', error);
  }
  return computedAt;
}

// ── Build data context ──

/** Exported so the temperature lab can score the same facts the page uses. */
export function buildDataContext(td: TickerData): string {
  const lines: string[] = [`=== ${td.symbol} ===`];

  if (td.profile) {
    lines.push(`Company: ${td.profile.name}`);
    lines.push(`Industry: ${td.profile.industry}`);
    lines.push(`Market Cap: $${(td.profile.marketCapitalization * 1_000_000).toLocaleString('en-US')}`);
    lines.push(`Exchange: ${td.profile.exchange}`);
  }

  if (td.quote) {
    lines.push(`Current Price: $${td.quote.c}`);
    lines.push(`Change: ${td.quote.d >= 0 ? '+' : ''}${td.quote.d} (${td.quote.dp >= 0 ? '+' : ''}${td.quote.dp}%)`);
    lines.push(`Day Range: $${td.quote.l} - $${td.quote.h}`);
    lines.push(`Previous Close: $${td.quote.pc}`);
  }

  if (td.financials?.metric) {
    const m = td.financials.metric;
    const ml: string[] = [];
    if (m['peBasicExclExtraTTM'] != null) ml.push(`P/E (TTM): ${m['peBasicExclExtraTTM']?.toFixed(2)}`);
    if (m['psTTM'] != null) ml.push(`P/S (TTM): ${m['psTTM']?.toFixed(2)}`);
    if (m['pbQuarterly'] != null) ml.push(`P/B: ${m['pbQuarterly']?.toFixed(2)}`);
    if (m['epsGrowthTTMYoy'] != null) ml.push(`EPS Growth YoY: ${m['epsGrowthTTMYoy']?.toFixed(2)}%`);
    if (m['revenueGrowthTTMYoy'] != null) ml.push(`Revenue Growth YoY: ${m['revenueGrowthTTMYoy']?.toFixed(2)}%`);
    if (m['roeTTM'] != null) ml.push(`ROE (TTM): ${m['roeTTM']?.toFixed(2)}%`);
    if (m['currentRatioQuarterly'] != null) ml.push(`Current Ratio: ${m['currentRatioQuarterly']?.toFixed(2)}`);
    if (m['totalDebtToEquityQuarterly'] != null) ml.push(`D/E Ratio: ${m['totalDebtToEquityQuarterly']?.toFixed(2)}`);
    else if (m['totalDebt/totalEquityQuarterly'] != null) ml.push(`D/E Ratio: ${m['totalDebt/totalEquityQuarterly']?.toFixed(2)}`);
    else if (m['debtEquityQuarterly'] != null) ml.push(`D/E Ratio: ${m['debtEquityQuarterly']?.toFixed(2)}`);
    if (m['dividendYieldIndicatedAnnual'] != null) ml.push(`Dividend Yield: ${m['dividendYieldIndicatedAnnual']?.toFixed(2)}%`);
    if (m['52WeekHigh'] != null) ml.push(`52W High: $${m['52WeekHigh']}`);
    if (m['52WeekLow'] != null) ml.push(`52W Low: $${m['52WeekLow']}`);
    if (m['beta'] != null) ml.push(`Beta: ${m['beta']?.toFixed(2)}`);
    if (ml.length > 0) {
      lines.push('Key Metrics:');
      lines.push(...ml.map(l => `  ${l}`));
    }
  }

  if (td.recommendations?.length) {
    const r = td.recommendations[0];
    lines.push(`Analyst Consensus (${r.period}): ${r.strongBuy} Strong Buy, ${r.buy} Buy, ${r.hold} Hold, ${r.sell} Sell, ${r.strongSell} Strong Sell`);
  }

  if (td.earnings?.length) {
    lines.push('Recent Earnings:');
    td.earnings.slice(0, 4).forEach(e => {
      const beat = e.surprise != null ? (e.surprise > 0 ? ' (BEAT)' : e.surprise < 0 ? ' (MISS)' : ' (MET)') : '';
      lines.push(`  Q${e.quarter} ${e.year}: Actual $${e.actual ?? 'N/A'} vs Est $${e.estimate ?? 'N/A'}${beat}`);
    });
  }

  if (td.news?.length) {
    lines.push('Recent Headlines:');
    td.news.slice(0, 5).forEach(n => {
      const date = new Date(n.datetime * 1000).toISOString().split('T')[0];
      lines.push(`  [${date}] ${n.headline} (${n.source})`);
    });
  }

  return lines.join('\n');
}

// ── System prompt ──

export const ANALYZE_SYSTEM_PROMPT = `${NO_ADVICE_GUARDRAIL}

You are a senior equity research analyst at Helm Intelligence, an institutional-grade financial terminal. You deliver neutral, data-rich, factual analysis.

RULES:
- Always reference SPECIFIC numbers from the data. Never say "strong growth" without the exact percentage.
- Present the data and both sides neutrally. Do not take a directional stance or recommend any action.
- Format monetary values: $2,150,000,000 → $2.15B. Use B/M/T suffixes.
- Every sentence should contain a number or specific insight.
- Respond with valid JSON. Do NOT include markdown code fences.

Respond with this JSON structure:
{
  "type": "stock_analysis",
  "ticker": "SYMBOL",
  "companyName": "Full Company Name",
  "verdict": "neutral",
  "summary": "One concise paragraph with specific numbers, factual, no thesis/stance.",
  "metrics": [
    { "label": "Metric Name", "value": "Formatted Value", "change": "+X.X%" or null, "context": "vs benchmark" or null }
  ],
  "bullCase": "2-3 sentences with specific data points framing the bullish case some investors cite.",
  "bearCase": "2-3 sentences with specific data points framing the bearish case some investors cite.",
  "recommendation": "One neutral factual takeaway sentence. No buy/sell/hold, no advisability.",
  "newsHighlights": [
    { "headline": "...", "sentiment": "positive" | "negative" | "neutral", "date": "YYYY-MM-DD" }
  ]
}

"verdict" MUST always be "neutral". Include 4-6 metrics (always include Price). Include 2-4 news highlights if available.`;

// ── Main export ──

export interface AnalyzeStockResult {
  analysis: StockAnalysis | null;
  fromCache: boolean;
  computedAt: string | null;
  dataSources: string[];
  methodologyVersion: string;
}

// React cache() dedupes within a single request — generateMetadata and the
// page component previously each ran the full Finnhub + OpenAI pipeline on a
// cache miss, doubling latency and API usage.
export const analyzeStock = cache(async (ticker: string, allowGenerate = true, anonIp?: string): Promise<AnalyzeStockResult> => {
  const parsed = parseResearchTicker(ticker);
  const emptyResult: AnalyzeStockResult = {
    analysis: null,
    fromCache: false,
    computedAt: null,
    dataSources: DATA_SOURCES,
    methodologyVersion: METHODOLOGY_VERSION,
  };
  if (!parsed.ok) {
    return emptyResult;
  }
  const symbol = parsed.ticker;

  // Check cache first
  const cached = await getCachedAnalysis(symbol);
  if (cached) {
    return {
      analysis: cached.analysis,
      fromCache: true,
      computedAt: cached.computedAt,
      dataSources: cached.dataSources,
      methodologyVersion: cached.methodologyVersion,
    };
  }

  // Being refused permission to regenerate is NOT the same as "this ticker does not
  // exist", but both used to return emptyResult, and app/analyze/[ticker] turns a null
  // analysis into notFound(). Anonymous generation is capped at 60 per 10 minutes
  // GLOBALLY, so a crawler sweeping the 130 sitemap'd tickers past an expired cache
  // 404'd our own indexed pages. Serve the last analysis we computed instead; its real
  // computedAt goes with it, so the page is honest about the age.
  const staleFallback = async (): Promise<AnalyzeStockResult> => {
    const stale = await getCachedAnalysis(symbol, { ignoreTtl: true });
    if (!stale) return emptyResult;
    return {
      analysis: stale.analysis,
      fromCache: true,
      computedAt: stale.computedAt,
      dataSources: stale.dataSources,
      methodologyVersion: stale.methodologyVersion,
    };
  };

  // Cost guard: callers (the public SEO page) pass allowGenerate=false for tickers
  // outside their allowlist. Cached entries above still serve; this blocks a cache-miss
  // from spending Finnhub + OpenAI on scripted iteration over arbitrary valid tickers.
  if (!allowGenerate) {
    return staleFallback();
  }

  // Anonymous public path (anonIp set): gate before spending any paid call.
  // 1) validity — real SEC ticker or curated ETF, else a garbage string never
  //    reaches Finazon/OpenAI. 2) rate-limit per-IP + global to bound spend.
  // Authed/cron callers omit anonIp and skip this entirely.
  if (anonIp !== undefined) {
    if (!(await isAnalyzableTicker(symbol))) {
      return emptyResult;
    }
    if (!(await canGenerateAnon(anonIp))) {
      return staleFallback();
    }
  }

  // Fetch financial data
  const tickerData = await getFullTickerData(symbol);

  // If no data at all (invalid ticker), return null
  if (!tickerData.quote && !tickerData.profile) {
    return emptyResult;
  }

  const dataContext = buildDataContext(tickerData);

  try {
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: `${INJECTION_GUARD}\n${ANALYZE_SYSTEM_PROMPT}` },
        { role: 'user', content: `FINANCIAL DATA:\n${fence(dataContext, 'MARKET_DATA')}\n\nAnalyze ${symbol} stock.` },
      ],
      temperature: 0.7,
      max_tokens: 1500,
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) return emptyResult;

    let cleaned = content.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }

    let analysis: StockAnalysis;
    try {
      analysis = JSON.parse(cleaned);
      analysis.type = 'stock_analysis';
      // Ensure required arrays exist
      if (!Array.isArray(analysis.metrics)) analysis.metrics = [];
      if (!Array.isArray(analysis.newsHighlights)) analysis.newsHighlights = [];
      if (!analysis.ticker) analysis.ticker = symbol;
      if (!analysis.verdict) analysis.verdict = 'neutral';

      // Every figure has to trace to the fetched data. This page runs at
      // temperature 0.7 and its prompt orders a number in every sentence, so it
      // is the surface most able to invent one, and the only one a stranger
      // sees without an account. A metric row that cannot be traced is dropped
      // rather than shown: a wrong number beside a real ticker is worse than a
      // shorter table. Prose is logged, not edited, since cutting a figure out
      // of a sentence leaves worse prose than leaving it.
      const metricFigures = analysis.metrics
        .map((m) => `${m.value ?? ''} ${m.change ?? ''}`)
        .join(' \n ');
      const metricCheck = verifyNumbers(metricFigures, dataContext);
      if (!metricCheck.ok) {
        const before = analysis.metrics.length;
        analysis.metrics = analysis.metrics.filter((m) =>
          verifyNumbers(`${m.value ?? ''} ${m.change ?? ''}`, dataContext).ok,
        );
        console.warn(
          `[analyze] ${symbol}: dropped ${before - analysis.metrics.length} metric(s), ${describeCheck(metricCheck)}`,
        );
        logFigureCheck({ surface: 'analyze', ref: symbol, model: 'gpt-4o-mini', check: metricCheck });
      }
      const proseCheck = verifyNumbers(
        [analysis.summary, analysis.bullCase, analysis.bearCase, analysis.recommendation]
          .filter(Boolean)
          .join('\n'),
        dataContext,
      );
      if (!proseCheck.ok) {
        console.warn(`[analyze] ${symbol} prose: ${describeCheck(proseCheck)}`);
        logFigureCheck({ surface: 'analyze', ref: symbol, model: 'gpt-4o-mini', check: proseCheck });
      }

      // Enrich AI-generated headlines with URLs from the original Finnhub data
      if (tickerData.news?.length && analysis.newsHighlights.length) {
        for (const highlight of analysis.newsHighlights) {
          // Exact (normalized) match only. Loose substring matching let a fabricated
          // AI headline borrow a real article's URL — a citation-integrity hole.
          const match = tickerData.news.find(n =>
            n.headline.trim().toLowerCase() === highlight.headline.trim().toLowerCase()
          );
          if (match?.url) highlight.url = match.url;
        }
      }
    } catch (parseError) {
      console.error(`Failed to parse analysis for ${symbol}:`, parseError);
      return staleFallback();
    }

    // Cache the result — returns the computed_at ISO string
    const computedAt = await setCachedAnalysis(symbol, analysis);

    return {
      analysis,
      fromCache: false,
      computedAt,
      dataSources: DATA_SOURCES,
      methodologyVersion: METHODOLOGY_VERSION,
    };
  } catch (error) {
    console.error('Stock analysis failed:', error);
    return staleFallback();
  }
});
