import { describe, it, expect, vi } from 'vitest';

// judgeMechanisms builds its client from the default export of 'openai'. The
// mock returns a fixed usage block so the test can check the ledger, which is
// the only thing that puts this gpt-4o call into the hourly [cost] line.
const create = vi.fn(async () => ({
  choices: [{ message: { content: JSON.stringify({ mechanisms: [] }) } }],
  usage: { prompt_tokens: 4000, completion_tokens: 1000, prompt_tokens_details: { cached_tokens: 0 } },
}));
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create } };
  },
}));

import { isMechanismRejudgeRun, MECHANISM_REJUDGE_UTC_HOUR } from '@/lib/content/judge-runner';
import { judgeMechanisms, MECHANISM_MODEL } from '@/lib/content/mechanism-judge';
import { costUsd, emptyLedger } from '@/lib/ai/pricing';

describe('isMechanismRejudgeRun', () => {
  it('is false on every hourly run before the last one (13:00-20:00 UTC)', () => {
    for (let h = 13; h < MECHANISM_REJUDGE_UTC_HOUR; h++) {
      expect(isMechanismRejudgeRun(new Date(Date.UTC(2026, 11, 10, h, 3)))).toBe(false);
    }
  });

  it('is true on the 21:00 UTC run, the last one in vercel.json', () => {
    expect(isMechanismRejudgeRun(new Date(Date.UTC(2026, 11, 10, 21, 3)))).toBe(true);
  });
});

describe('judgeMechanisms ledger', () => {
  const findings = [
    { id: 'a', title: 'Margins up', excerpt: 'Gross margin rose.', dateISO: '2026-12-01' },
    { id: 'b', title: 'Margins up again', excerpt: 'Gross margin rose again.', dateISO: '2026-12-02' },
  ];

  it('records the call tokens and model price when a ledger is passed', async () => {
    const ledger = emptyLedger();
    await judgeMechanisms('Pillar', null, findings, MECHANISM_MODEL, ledger);
    expect(create).toHaveBeenCalledTimes(1);
    expect(ledger.byModel[MECHANISM_MODEL]?.calls).toBe(1);
    expect(ledger.costUsd).toBeCloseTo(costUsd(MECHANISM_MODEL, { input: 4000, output: 1000, cacheRead: 0, cacheWrite: 0 }), 6);
  });

  it('still works with no ledger (the scripts call it that way)', async () => {
    const out = await judgeMechanisms('Pillar', null, findings);
    expect(create).toHaveBeenCalledTimes(2);
    expect(out.flatMap((m) => m.memberIds).sort()).toEqual(['a', 'b']);
  });
});
