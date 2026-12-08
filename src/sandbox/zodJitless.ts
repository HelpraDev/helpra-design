import { z } from "zod";

// The public bundle runs under CSP without eval. Configure Zod before importing schemas.
z.config({ jitless: true });
