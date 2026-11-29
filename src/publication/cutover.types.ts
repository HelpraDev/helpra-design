import type { z } from 'zod';
import type { cutoverBindingSchema, cutoverProofSchema } from './cutover.schemas.js';

export type CutoverBinding = z.infer<typeof cutoverBindingSchema>;
export type CutoverProof = z.infer<typeof cutoverProofSchema>;
