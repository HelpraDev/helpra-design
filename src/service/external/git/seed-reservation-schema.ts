import { z } from 'zod';
import { gitOidSchema, gitProfileSchema, gitSourceSchema } from '../../../contracts/external-integrations.js';

export const seedProfileSchema = z.object(gitProfileSchema.pick({ id: true, version: true, provider: true, baseOrigin: true, account: true }).shape);
const key = z.string().max(160);
export type SeedProfile = z.infer<typeof seedProfileSchema>;

export const seedReservationCommands = {
  pinSeed: z.strictObject({ action: z.literal('pinSeed'), key, profiles: z.array(seedProfileSchema).min(1).max(2),
    destination: gitSourceSchema, oid: gitOidSchema, sameRepo: z.boolean() }),
  unpinSeed: z.strictObject({ action: z.literal('unpinSeed'), key }),
  readSeedPin: z.strictObject({ action: z.literal('readSeedPin'), key }),
  listSeedPins: z.strictObject({ action: z.literal('listSeedPins') }),
};
export const seedReservationResults = {
  pinSeed: z.boolean(), unpinSeed: z.boolean(),
  readSeedPin: z.strictObject({ profiles: seedReservationCommands.pinSeed.shape.profiles, destination: gitSourceSchema,
    oid: gitOidSchema, sameRepo: z.boolean() }).nullable(),
  listSeedPins: z.array(gitSourceSchema.extend({ oid: gitOidSchema, sameRepo: z.boolean() })),
};
