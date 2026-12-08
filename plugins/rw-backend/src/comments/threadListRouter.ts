import { createHash } from "node:crypto";
import type {
  BackstageCredentials,
  HttpAuthService,
  PermissionsService,
} from "@backstage/backend-plugin-api";
import { parseEntityRef, stringifyEntityRef } from "@backstage/catalog-model";
import { InputError, ServiceUnavailableError } from "@backstage/errors";
import type { CatalogService } from "@backstage/plugin-catalog-node";
import { AuthorizeResult } from "@backstage/plugin-permission-common";
import { rwCommentReadPermission } from "@rwdocs/backstage-plugin-rw-common";
import PromiseRouter from "express-promise-router";
import type { Router } from "express";
import { z } from "zod";
import type { CommentThreadsStore } from "./CommentThreadsStore";
import { snippetFromHtml } from "./snippet";
import { rawSortValue, toIso } from "./timestamps";

const MAX_ENTITY_REFS = 50;
const MAX_ENTITY_REF_LENGTH = 200;
const CATALOG_BATCH_SIZE = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const filterSchema = z.enum(["open", "resolved", "unanswered"]);
const cursorSchema = z.object({
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  lastKey: z.tuple([
    z
      .union([
        z.number().int(),
        z
          .string()
          .max(64)
          .regex(/^\d{4}-\d{2}-\d{2}[T ]/),
      ])
      .refine((value) => /^(?!0000)\d{4}-/.test(toIso(value) ?? "")),
    z.uuid(),
  ]),
});

function parseEntityRefs(value: unknown): string[] {
  const refs = Array.isArray(value) ? value : [value];
  if (!refs.length || refs.length > MAX_ENTITY_REFS) {
    throw new InputError(`Provide between 1 and ${MAX_ENTITY_REFS} entityRef values`);
  }
  const normalized = refs.map((ref) => {
    if (
      typeof ref !== "string" ||
      ref.length > MAX_ENTITY_REF_LENGTH ||
      !/^[^:/\s]+:[^:/\s]+\/[^:/\s]+$/.test(ref)
    ) {
      throw new InputError("entityRef must be a fully qualified catalog ref (kind:namespace/name)");
    }
    try {
      return stringifyEntityRef(parseEntityRef(ref));
    } catch {
      throw new InputError("Invalid entityRef");
    }
  });
  return [...new Set(normalized)].sort();
}

function parseLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_LIMIT;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new InputError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  const limit = Number(value);
  if (limit < 1 || limit > MAX_LIMIT) {
    throw new InputError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return limit;
}

function readCursor(value: unknown, scope: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(value)) {
    throw new InputError("Invalid comment threads cursor");
  }
  try {
    const cursor = cursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
    if (cursor.scope === scope) return cursor.lastKey;
  } catch {
    throw new InputError("Invalid comment threads cursor");
  }
  throw new InputError("Cursor does not match the requested entity refs and filter");
}

async function visibleSites(
  candidateRefs: string[],
  catalog: Pick<CatalogService, "getEntitiesByRefs">,
  credentials: BackstageCredentials,
): Promise<string[]> {
  const visible: string[] = [];
  try {
    for (let i = 0; i < candidateRefs.length; i += CATALOG_BATCH_SIZE) {
      const entityRefs = candidateRefs.slice(i, i + CATALOG_BATCH_SIZE);
      // Like the page-comments route, require a catalog entity visible to this caller.
      const { items } = await catalog.getEntitiesByRefs(
        { entityRefs, fields: ["kind", "metadata.namespace", "metadata.name"] },
        { credentials },
      );
      const returned = new Set(items.flatMap((item) => (item ? [stringifyEntityRef(item)] : [])));
      visible.push(...entityRefs.filter((ref) => returned.has(ref)));
    }
  } catch {
    throw new ServiceUnavailableError("Catalog unavailable");
  }
  return visible;
}

export function createCommentThreadsRouter(deps: {
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  catalog: Pick<CatalogService, "getEntitiesByRefs">;
  threads: CommentThreadsStore;
}): Router {
  const { httpAuth, permissions, catalog, threads } = deps;
  const router = PromiseRouter();
  router.get("/comments/threads", async (req, res) => {
    const credentials = await httpAuth.credentials(req);
    const [decision] = await permissions.authorize([{ permission: rwCommentReadPermission }], {
      credentials,
    });
    if (decision?.result !== AuthorizeResult.ALLOW) {
      res.status(403).end();
      return;
    }

    const entityRefs = parseEntityRefs(req.query.entityRef);
    const parsedFilter = filterSchema.safeParse(req.query.filter ?? "open");
    if (!parsedFilter.success) throw new InputError("filter must be open, resolved, or unanswered");
    const filter = parsedFilter.data;
    const limit = parseLimit(req.query.limit);
    const scope = createHash("sha256")
      .update(JSON.stringify([entityRefs, filter]))
      .digest("hex");
    const lastKey = readCursor(req.query.cursor, scope);
    const candidates = await threads.candidateSiteRefs(entityRefs);
    const siteRefs = await visibleSites(candidates, catalog, credentials);
    const page = await threads.listPage(entityRefs, siteRefs, { filter, limit, lastKey });
    const items = page.rows.map((row) => ({
      entityRef: row.entity_ref,
      siteRef: row.site_ref,
      pageRef: row.page_ref,
      threadId: row.id,
      status: row.status,
      bodySnippet: snippetFromHtml(row.body_html),
      replyCount: row.reply_count,
    }));
    const last = page.rows.at(-1);
    const nextCursor =
      page.hasMore && last
        ? Buffer.from(
            JSON.stringify({ scope, lastKey: [rawSortValue(last.updated_at), last.id] }),
          ).toString("base64url")
        : undefined;
    res.json({ items, pageInfo: nextCursor ? { nextCursor } : {} });
  });
  return router;
}
