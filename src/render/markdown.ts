// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
/**
 * Adapt markdown to Feishu Card 2.0 (design 7.3). Only the necessary fixes are made, not a full markdown conversion:
 * - add the closing fence to a code block left unclosed in the middle of streaming, so that everything after it is not treated as code;
 * - turn external images (a card can only use img_key) into links;
 * - keep at most MAX_TABLES tables (a card limits the number of tables) and turn the rest into code blocks;
 * - neutralize Feishu extension tags such as `<at ...>`, to keep the agent from outputting @everyone. This is done on every line,
 *   code included: telling code from text only approximates the renderer's parser, so it must not decide what gets neutralized.
 */
export const MAX_TABLES = 5;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const SEP_CELL = /^:?-{3,}:?$/;

/** GFM table separator row such as `| --- | :---: |` (checked cell by cell, so there is no backtracking) */
function isTableSeparator(line: string): boolean {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').every((c) => SEP_CELL.test(c.trim()));
}
const LARK_TAGS = /<(\/?)(at|font|text_tag|link|person|local_datetime|number_tag|record)\b/gi;
const neutralize = (s: string): string => s.replace(LARK_TAGS, '&lt;$1$2');
/**
 * External image `![alt](url "title")`. Every repeat is bounded and the URL and the optional title cannot trade characters
 * (the title must start with whitespace), so a long non-matching line costs linear time instead of quadratic.
 */
const IMAGE = /!\[([^\]\n]{0,500})\]\((https?:\/\/[^)\s]{1,2048})(?:\s[^)\n]{0,500})?\)/g;

export function prepareCardMarkdown(input: string): string {
  const lines = input.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = FENCE.exec(line);
    if (fence) {
      out.push(neutralize(line));
      if (m && m[1]!.startsWith(fence[0]!) && m[1]!.length >= fence.length && line.trim() === m[1]) fence = null;
      continue;
    }
    if (m) {
      fence = m[1]!;
      out.push(neutralize(line));
      continue;
    }
    // Table: header row + separator row
    const next = lines[i + 1];
    if (line.includes('|') && next !== undefined && isTableSeparator(next)) {
      let j = i + 2;
      while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim()) j++;
      const block = lines.slice(i, j);
      tables++;
      if (tables > MAX_TABLES) out.push('```', ...block.map(neutralize), '```');
      else out.push(...block.map(fixInline));
      i = j - 1;
      continue;
    }
    out.push(fixInline(line));
  }
  if (fence) out.push(fence);
  return out.join('\n');
}

function fixInline(line: string): string {
  // Images inside inline code are left alone; tags are neutralized everywhere
  return line
    .split(/(`[^`]*`)/)
    .map((seg, idx) =>
      // An image the bounded pattern does not take (an over-long URL, say) still must not reach the card as an image: drop its "!"
      neutralize(idx % 2 === 1 ? seg : seg.replace(IMAGE, (_m, alt: string, url: string) => `[${alt || '图片'}](${url})`).replace(/!\[/g, '[')),
    )
    .join('');
}
