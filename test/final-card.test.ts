// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import { describe, expect, it, vi } from 'vitest';

const seen: number[] = [];
vi.mock('../src/render/markdown.ts', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/render/markdown.ts')>();
  return { ...m, prepareCardMarkdown: (s: string) => (seen.push(s.length), m.prepareCardMarkdown(s)) };
});

const { ANSWER_MAX_CHARS, buildFinalCardFitted } = await import('../src/render/cards.ts');
const { applyEvent, newTurnState } = await import('../src/render/turn-state.ts');

describe('最终卡片长度', () => {
  it('超长回答先截断再做 markdown 适配：整段不受信的输出从不交给正则', () => {
    const st = newTurnState();
    applyEvent(st, { type: 'text', delta: 'x'.repeat(ANSWER_MAX_CHARS * 20) });
    applyEvent(st, { type: 'done' });
    const { truncated } = buildFinalCardFitted(st);
    expect(truncated).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.max(...seen)).toBeLessThanOrEqual(ANSWER_MAX_CHARS);
  });
});
