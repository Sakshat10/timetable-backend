// Which seeded administrator starts each timetable generation of the dashboard seed, in the order the seed runs them.
//
// POST /api/timetable-generations is limited to 3 per ADMIN and 6 per SCHOOL per 10 minutes (src/middleware/operation-limits.ts, generationLimiter).
// The seed needs 4 generations within a few minutes, so the 4th is started by a second, ordinary administrator of the SAME school (created through
// POST /api/admins). Both limits stay exactly as they are: 3 + 1 per admin, 4 of 6 for the school.
// test-e2e-seed-generation-limits.ts replays this plan through the real limiter and checks that seed.ts follows it.

export type SeedAdmin = 'primary' | 'generation';

export const SEED_GENERATIONS = [
  { key: 'previousPublished', admin: 'primary' },
  { key: 'currentV1', admin: 'primary' },
  { key: 'currentV2', admin: 'primary' },
  { key: 'currentDraft', admin: 'generation' },
] as const satisfies ReadonlyArray<{ key: string; admin: SeedAdmin }>;

export type GenerationKey = (typeof SEED_GENERATIONS)[number]['key'];

/** The generation at position `index` (0-based) of the seed; throws if the seed starts generations in another order or more than planned. */
export function plannedGeneration(index: number, key: GenerationKey): { key: GenerationKey; admin: SeedAdmin } {
  const planned = SEED_GENERATIONS[index];
  if (!planned || planned.key !== key) {
    throw new Error(`seed generation #${index + 1} is '${key}' but the plan expects '${planned?.key ?? 'nothing'}' (update e2e/dashboard/lib/generation-plan.ts and its test)`);
  }
  return planned;
}
