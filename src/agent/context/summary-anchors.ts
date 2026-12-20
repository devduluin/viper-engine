/**
 * Summary v3 (PLAN-KOMPAKSI §8, 1C) barrel. The sections live in summary-sections.ts (v3), the fact section that v4
 * and v5 add lives in summary-facts.ts, and the shared text preparation lives in summary-scan.ts. Kept as one import
 * surface so callers (summary.ts, prepare.ts, tests) do not need to know the split.
 */
export {
  RECENT_SHARE, USER_SHARE, anchorSection, anchoredExcerpt, messageAnchors, recentSection, renderSections, userSection,
} from './summary-sections.js';
export { anchoredFactsExcerpt, factsSection, labeledFactsExcerpt, messageFacts } from './summary-facts.js';