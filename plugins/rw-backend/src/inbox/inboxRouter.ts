import type { Router } from "express";
import PromiseRouter from "express-promise-router";
import type {
  HttpAuthService,
  PermissionsService,
  UserInfoService,
} from "@backstage/backend-plugin-api";
import { AuthorizeResult } from "@backstage/plugin-permission-common";
import { rwCommentReadPermission } from "@rwdocs/backstage-plugin-rw-common";
import { authorizeReadableSites } from "../authorizeSite";
import type { CommentStore } from "../comments/CommentStore";
import type { SiteRefreshStore } from "../siteIndex/SiteRefreshStore";
import type { InboxStore } from "./InboxStore";
import { rawSortValue } from "../comments/timestamps";
import { toInboxItem } from "./mapping";
import { encodeCursor, decodeCursor } from "./cursor";

export interface InboxRouterDeps {
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  userInfo: UserInfoService;
  store: InboxStore;
  commentStore: CommentStore;
  siteRefreshStore: Pick<SiteRefreshStore, "anyBuilt">;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function parseLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

export function createInboxRouter(deps: InboxRouterDeps): Router {
  const { httpAuth, permissions, userInfo, store, commentStore, siteRefreshStore } = deps;
  const router = PromiseRouter();

  router.get("/comments/inbox", async (req, res) => {
    const credentials = await httpAuth.credentials(req, { allow: ["user"] });
    const decision = await permissions.authorize([{ permission: rwCommentReadPermission }], {
      credentials,
    });
    if (decision[0].result !== AuthorizeResult.ALLOW) {
      res.status(403).end();
      return;
    }
    const cursorParam = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    const cursor = cursorParam ? decodeCursor(cursorParam) : undefined;
    const filter = cursor?.filter ?? (req.query.filter === "unanswered" ? "unanswered" : "open");
    const sort = cursor?.sort ?? (req.query.sort === "oldest" ? "oldest" : "newest");
    const lastKey = cursor?.lastKey;
    const limit = parseLimit(req.query.limit);

    const [{ ownershipEntityRefs }, built] = await Promise.all([
      userInfo.getUserInfo(credentials),
      siteRefreshStore.anyBuilt(),
    ]);
    const siteRefs = await authorizeReadableSites(
      permissions,
      credentials,
      await store.ownedOpenThreadSiteRefs(ownershipEntityRefs),
    );

    // Counts must use current permissions even when a cursor was issued earlier.
    const [page, { openCount, unansweredCount }] = await Promise.all([
      store.ownedOpenThreadsPage(ownershipEntityRefs, siteRefs, { filter, sort, lastKey, limit }),
      store.counts(ownershipEntityRefs, siteRefs),
    ]);
    const replyCountMap = await commentStore.replyCountsFor(page.rows.map((r) => r.id));
    const items = page.rows.map((r) => toInboxItem(r, replyCountMap.get(r.id) ?? 0));

    let nextCursor: string | undefined;
    if (page.hasMore && page.rows.length > 0) {
      const last = page.rows[page.rows.length - 1];
      nextCursor = encodeCursor({
        filter,
        sort,
        lastKey: [rawSortValue(last.updated_at), last.id],
      });
    }

    res.json({
      built,
      items,
      pageInfo: nextCursor ? { nextCursor } : {},
      openCount,
      unansweredCount,
    });
  });

  return router;
}
