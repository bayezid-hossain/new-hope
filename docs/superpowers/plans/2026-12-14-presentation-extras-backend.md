# Presentation extras + Beautify: backend plan

Spec: `poultry-solution/docs/superpowers/specs/2026-12-14-presentation-autofill-beautify-design.md` (Part 1 procedure, Part 2 AI action list).
Branch: `feat/presentation-extras`. Read-only on the dev DB; never the production host.

## A. `officer.reports.presentationExtras({ year, month })`

Logic in `lib/reports/presentation-extras.ts` (callable without tRPC: `getPresentationExtras(db, officerId, { year, month }, now?)`),
router entry in `trpc/routers/officer/monthly-doc-placement-report.ts` (the `officer.reports` router; `proProcedure`, officer = `ctx.user.id`
like the other report procedures). Month boundaries in Asia/Dhaka (UTC+6, no DST), as the AI quota day.

1. Test first: `scripts/verify-presentation-extras.ts`
   - pure helpers: Dhaka year/month bounds, disease splitting/normalising/top 4, deleted-name suffix strip, bags -> tons.
   - dev-DB (read-only, refuses the production host): pick the officer with most data, run the query, check
     12 months each, tons = bags*50/1000, capacity >= every DOC of that farmer, empty farmers have no active cycle,
     customers <= 20 sorted by birds, output passes the zod schema; cross-check one month's feed bags with an independent SQL.
2. Data-source checks (done before coding): stock_logs types in use (`RESTOCK` legacy + `STOCK_ADDED` current, positive amounts;
   `Initial Stock Assignment` is an opening balance, not a delivery; transfers move feed between farms; `ADJUSTMENT` rows
   referencing a delivery log correct/revert it). Feed orders only cover one of the delivery paths (confirm writes STOCK_ADDED).
3. Implement grouped queries (one per field family, all keyed by officer, no N+1), zod output schema with caps.
4. Wire the procedure; tsc clean for the touched files.

## B. `ai.presentation.beautify({ lang, slide })`

1. Test first (in `scripts/verify-ai-presentation.ts`, fakes only): action schema (7 types, invalid dropped, unknown elementId /
   variant / chart type dropped, icon normalised to INFOGRAPHIC_ICONS), grounding (`shorten` / `bullets` with a number not in that
   element's text dropped; names kept), budget (AI_TOO_LARGE before a use), max 6 actions.
2. Implement `prepareBeautify` / `finishBeautify` in `lib/ai/presentation-requests.ts`, prompt in `lib/ai/presentation-prompts.ts`,
   route in `trpc/routers/ai-presentation.ts` (a "text" use via withUse).
3. Live smoke (no DB): one call on a long-paragraph text slide and a chart slide; record the actions.

## Finish
Run both scripts, tsc on touched files, push, PR to main.
