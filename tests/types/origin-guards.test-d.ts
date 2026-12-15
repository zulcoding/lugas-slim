import { csrfGuard, defineApp, json, route } from "../../src/index";
import type { AppContract, ProblemFields, TrustedOriginsConfig } from "../../src/index";
import type { ClientOutcomesFor } from "../../src/client/types";

type Expect<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

const config = { trustedOrigins: ["https://app.example.test"] } as const satisfies TrustedOriginsConfig;
const app = defineApp({
  routes: {
    "/account": {
      POST: route({ before: [csrfGuard(config)], handler: () => json(200, { ok: true }) }),
    },
  },
});

type Outcome = ClientOutcomesFor<AppContract<typeof app>, "/account", "POST">;
type _OriginBlocked = Expect<Equal<Exclude<Outcome, { status: 200 }>, { readonly status: 403; readonly body: ProblemFields }>>;
