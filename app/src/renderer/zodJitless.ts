import { z } from 'zod';

// zod builds a fast parser with `new Function` when the page allows it, and finds out by trying once when the first object
// schema is made. The page's policy forbids code generation, so that test is a policy violation. Jitless parsing skips the
// test. `main.tsx` imports this module first, so it runs before any module that makes a schema.
z.config({ jitless: true });
