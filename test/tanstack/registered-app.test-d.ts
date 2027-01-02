// Type test, compiled by `bun run typecheck`: the middleware in an app that registers its router and start.
import { type Register, type RootRoute, type Router, createRootRoute, createRouter } from "@tanstack/react-router";
import { type StartInstance, createMiddleware, createServerFn, createStart } from "@tanstack/react-start";
import { expectTypeOf } from "vitest";
import type { Session } from "../../src/contract.js";
import { requireSessionMiddleware, sessionMiddleware } from "../../src/tanstack/middleware.js";

const router: Router<RootRoute<Register>> = createRouter({ routeTree: createRootRoute() });
const startInstance: StartInstance<[], true, readonly [typeof sessionMiddleware], []> = createStart(() => ({
  defaultSsr: true,
  requestMiddleware: [sessionMiddleware],
}));

// As an app's generated routeTree.gen.ts registers them.
declare module "@tanstack/react-start" {
  interface Register {
    ssr: true;
    router: typeof router;
    config: Awaited<ReturnType<typeof startInstance.getOptions>>;
  }
}

createServerFn().handler(async ({ context }) => {
  expectTypeOf(context.session).toEqualTypeOf<Session | null>();
});

createServerFn()
  .middleware([requireSessionMiddleware])
  .handler(async ({ context }) => {
    expectTypeOf(context.session).toEqualTypeOf<Session>();
  });

createMiddleware()
  .middleware([requireSessionMiddleware])
  .server(async ({ context, next }) => {
    expectTypeOf(context.session).toEqualTypeOf<Session>();
    return next();
  });
