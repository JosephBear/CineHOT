import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { EDUCATION_DAYS, EDUCATION_DIRECTIONS, EDUCATION_KINDS, type EducationDirection, type EducationKind } from "@aihot/contracts/education";
import { educationGuide, educationIndex } from "@aihot/backend/publication/education";
import { looseQuery, QueryError, sendProblem } from "../http/respond.ts";
import { siteHandler } from "./site.ts";

const enabled = () => process.env.EDUCATION_ENABLED === "true";
const filters = z.object({
  kind: z.union([z.literal(""), z.enum(Object.keys(EDUCATION_KINDS) as EducationKind[])]).default(""),
  direction: z.union([z.literal(""), z.enum(Object.keys(EDUCATION_DIRECTIONS) as EducationDirection[])]).default(""),
  days: z.union([z.literal(""), z.enum(EDUCATION_DAYS)]).default(""),
  q: z.string().trim().max(120).default(""),
  source: z.string().trim().max(200).default(""),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
});

export function registerEducation(app: FastifyInstance) {
  app.get("/api/site/education", siteHandler(async (req, reply) => {
    if (!enabled()) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "Not found." });
    const parsed = filters.safeParse(looseQuery(req));
    if (!parsed.success) throw new QueryError("无效的教学筛选条件");
    const { page, ...query } = parsed.data;
    reply.header("Cache-Control", "no-store").header("X-Accel-Expires", "0");
    return educationIndex(query, page);
  }));
  app.get("/api/site/education/:slug", siteHandler(async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const guide = enabled() && /^[a-z0-9-]{1,60}$/.test(slug) ? await educationGuide(slug) : null;
    if (!guide) return sendProblem(req, reply, { status: 404, code: "not_found", detail: "Not found." });
    reply.header("Cache-Control", "no-store").header("X-Accel-Expires", "0");
    return guide;
  }));
}
