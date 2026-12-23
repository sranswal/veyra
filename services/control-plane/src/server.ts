import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { TeamRecord, TraceStore } from "@veyra/db";

export interface SessionResolver {
  resolve(request: FastifyRequest): Promise<TeamRecord | null>;
}

export interface ControlPlaneDeps {
  store: TraceStore;
  sessionResolver: SessionResolver;
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

/**
 * Local-only dev session resolver mapped strictly server-side to a seeded team.
 * Disabled when NODE_ENV=production or devAuthEnabled=false.
 * NEVER reads team IDs from browser headers, query strings or request bodies.
 */
export function createLoopbackDevSessionResolver(options: {
  enabled: boolean;
  isProduction: boolean;
  lookupTeamBySlug: (slug: string) => Promise<TeamRecord | null>;
  defaultSlug: string;
}): SessionResolver {
  return {
    async resolve(request: FastifyRequest): Promise<TeamRecord | null> {
      if (!options.enabled || options.isProduction) {
        return null;
      }
      if (!isLoopbackAddress(request.ip)) {
        return null;
      }
      return options.lookupTeamBySlug(options.defaultSlug);
    },
  };
}

export function buildControlPlaneServer(deps: ControlPlaneDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/healthz", () => ({
    status: "ok",
    service: "control-plane",
  }));

  app.get<{
    Querystring: { limit?: string; since?: string; until?: string };
  }>("/api/activity", async (request, reply) => {
    const team = await deps.sessionResolver.resolve(request);
    if (!team) {
      return reply.code(401).send({
        error: {
          message: "Authentication required for control-plane reads.",
          type: "authentication_error",
          code: "unauthorized",
        },
      });
    }

    const rawLimit = Number(request.query.limit ?? "50");
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.round(rawLimit), 1), 200)
      : 50;

    const options: { limit: number; sinceIso?: string; untilIso?: string } = {
      limit,
    };
    if (request.query.since && !Number.isNaN(Date.parse(request.query.since))) {
      options.sinceIso = new Date(request.query.since).toISOString();
    }
    if (request.query.until && !Number.isNaN(Date.parse(request.query.until))) {
      options.untilIso = new Date(request.query.until).toISOString();
    }

    // Team scope comes strictly from the server-side session — never from query/headers.
    const windowData = await deps.store.listActivity(
      team.id,
      { name: team.name, environment: team.environment },
      options,
    );

    return reply.code(200).send(windowData);
  });

  app.get<{ Params: { id: string } }>(
    "/api/requests/:id",
    async (request, reply) => {
      const team = await deps.sessionResolver.resolve(request);
      if (!team) {
        return reply.code(401).send({
          error: {
            message: "Authentication required for control-plane reads.",
            type: "authentication_error",
            code: "unauthorized",
          },
        });
      }

      const traceId = request.params.id.trim();
      if (!traceId) {
        return reply.code(400).send({
          error: {
            message: "Trace ID is required.",
            type: "invalid_request_error",
            code: "invalid_trace_id",
          },
        });
      }

      const trace = await deps.store.getTrace(team.id, team.name, traceId);
      if (!trace) {
        // Return 404 both for nonexistent traces AND traces owned by another team.
        return reply.code(404).send({
          error: {
            message: "Trace not found for this team.",
            type: "not_found_error",
            code: "trace_not_found",
          },
        });
      }

      return reply.code(200).send({
        trace,
        windowMeta: {
          teamLabel: team.name,
          routeLabel: "Gateway",
          intervalLabel: "Latest recorded",
          environmentLabel: trace.environment,
          isSampleData: false,
        },
      });
    },
  );

  return app;
}
