import { createTRPCContext } from "@/trpc/init";
import { appRouter } from "@/trpc/routers/_app";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";

// Route segment config (Next 15): AI calls run up to 45 s (Groq, all models) or 30 s (FLUX) plus DB time.
export const maxDuration = 60;

const handler = (req: Request) =>
  fetchRequestHandler({
    endpoint: "/api/trpc",
    req,
    router: appRouter,
    createContext: createTRPCContext,
    onError({ error, path }) {
      console.error(`[tRPC Error] on '${path ?? "<no-path>"}':`, error);
    },
  });

export { handler as GET, handler as POST };
