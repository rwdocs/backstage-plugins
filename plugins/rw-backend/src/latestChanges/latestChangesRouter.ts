import type { Router } from "express";
import PromiseRouter from "express-promise-router";
import type { HttpAuthService, PermissionsService } from "@backstage/backend-plugin-api";
import type { LatestChangesResponse } from "@rwdocs/backstage-plugin-rw-common";
import { authorizeReadableSites } from "../authorizeSite";
import type { SectionsReader } from "../siteIndex/SectionsReader";
import type { LatestChangesStore } from "./LatestChangesStore";
import { toLatestChangeItem } from "./mapping";
import { encodeLatestChangesCursor, decodeLatestChangesCursor } from "./latestChangesCursor";

export interface LatestChangesRouterDeps {
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  sections: Pick<SectionsReader, "siteRefs">;
  store: LatestChangesStore;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function parseLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

export function createLatestChangesRouter(deps: LatestChangesRouterDeps): Router {
  const { httpAuth, permissions, sections, store } = deps;
  const router = PromiseRouter();

  router.get("/pages/latest", async (req, res) => {
    const credentials = await httpAuth.credentials(req, { allow: ["user"] });
    const limit = parseLimit(req.query.limit);

    const cursorParam = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    const lastKey = cursorParam ? decodeLatestChangesCursor(cursorParam).lastKey : undefined;

    const siteRefs = await authorizeReadableSites(
      permissions,
      credentials,
      await sections.siteRefs(),
    );
    const page = await store.latestChangesPage({ lastKey, limit, siteRefs });
    const hasAnyDated = page.rows.length > 0 || (await store.hasAnyDated(siteRefs));

    const items = page.rows.map(toLatestChangeItem);

    let nextCursor: string | undefined;
    if (page.hasMore && page.rows.length > 0) {
      const last = page.rows[page.rows.length - 1];
      nextCursor = encodeLatestChangesCursor({
        lastKey: [Number(last.last_modified), last.site_ref, last.section_ref, last.subpath],
      });
    }

    const body: LatestChangesResponse = {
      hasAnyDated,
      items,
      pageInfo: nextCursor ? { nextCursor } : {},
    };
    res.json(body);
  });

  return router;
}
