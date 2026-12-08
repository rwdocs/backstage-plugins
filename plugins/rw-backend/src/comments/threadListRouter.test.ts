import { parseEntityRef } from "@backstage/catalog-model";
import { resolvePackagePath } from "@backstage/backend-plugin-api";
import { MiddlewareFactory } from "@backstage/backend-defaults/rootHttpRouter";
import { mockCredentials, mockServices, TestDatabases } from "@backstage/backend-test-utils";
import { catalogServiceMock } from "@backstage/plugin-catalog-node/testUtils";
import { AuthorizeResult } from "@backstage/plugin-permission-common";
import { rwCommentReadPermission } from "@rwdocs/backstage-plugin-rw-common";
import express from "express";
import request from "supertest";
import { insertComment } from "../inbox/__testUtils__/testHelpers";
import { CommentStore } from "./CommentStore";
import { CommentThreadsStore } from "./CommentThreadsStore";
import { createCommentsRouter } from "./router";

const databases = TestDatabases.create({ ids: ["SQLITE_3"] });
const system = "system:default/payments";
const component = "component:default/billing";
const host = "component:default/docs-host";
const root = "section:default/root";
const mounted = "section:default/mounted";
const credentials = mockCredentials.user("user:default/reader");
const path = "/comments/threads";

async function setup(options?: { commentsEnabled?: boolean; commentRead?: boolean }) {
  const knex = await databases.init("SQLITE_3");
  await knex.migrate.latest({
    directory: resolvePackagePath("@rwdocs/backstage-plugin-rw-backend", "migrations"),
  });
  const visible = new Set([host]);
  const catalog = catalogServiceMock.mock({
    getEntitiesByRefs: async ({ entityRefs }) => ({
      items: entityRefs.map((ref) => {
        if (!visible.has(ref)) return undefined;
        const { kind, namespace, name } = parseEntityRef(ref);
        return { apiVersion: "backstage.io/v1alpha1", kind, metadata: { namespace, name } };
      }),
    }),
  });
  const permissions = mockServices.permissions.mock({
    authorize: async (requests) =>
      requests.map(() => ({
        result: options?.commentRead === false ? AuthorizeResult.DENY : AuthorizeResult.ALLOW,
      })),
  });
  const app = express();
  const logger = mockServices.logger.mock();
  app.use(
    createCommentsRouter({
      store: new CommentStore(knex),
      threads: new CommentThreadsStore(knex),
      logger,
      httpAuth: mockServices.httpAuth({ defaultCredentials: credentials }),
      auth: mockServices.auth(),
      userInfo: mockServices.userInfo(),
      permissions,
      permissionsRegistry: mockServices.permissionsRegistry.mock(),
      catalog,
      commentsEnabled: options?.commentsEnabled ?? true,
    }),
  );
  app.use(MiddlewareFactory.create({ logger, config: mockServices.rootConfig() }).error());

  const addSection = (
    site_ref: string,
    section_ref: string,
    entity_ref: string,
    parent_section_ref: string | null = null,
  ) =>
    knex("sections").insert({
      site_ref,
      section_ref,
      entity_ref,
      section_path: "",
      parent_section_ref,
    });
  const seed = (site_ref: string, section_ref: string, overrides: Record<string, unknown> = {}) =>
    insertComment(knex, { site_ref, section_ref, ...overrides });
  return { api: request(app), visible, catalog, permissions, addSection, seed };
}

it("lists threads by attributed entity rather than host or section ancestry", async () => {
  const { api, addSection, seed, catalog } = await setup();
  await addSection(host, root, system);
  await addSection(host, mounted, component, root);
  const systemThread = await seed(host, root, { body_html: "<p>Check <strong>this</strong>.</p>" });
  const mountedThread = await seed(host, mounted);

  const single = await api.get(path).query({ entityRef: system.toUpperCase() }).expect(200);
  expect(single.body).toEqual({
    items: [
      {
        entityRef: system,
        siteRef: host,
        pageRef: `${root}#guide`,
        threadId: systemThread,
        status: "open",
        bodySnippet: "Check this.",
        replyCount: 0,
      },
    ],
    pageInfo: {},
  });
  expect(catalog.getEntitiesByRefs).toHaveBeenLastCalledWith(
    expect.objectContaining({ entityRefs: [host] }),
    { credentials },
  );
  const both = await api
    .get(path)
    .query({ entityRef: [system, component, system] })
    .expect(200);
  expect(both.body.items).toHaveLength(2);
  expect(both.body.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ threadId: systemThread, entityRef: system }),
      expect.objectContaining({ threadId: mountedThread, entityRef: component }),
    ]),
  );
  const byHost = await api.get(path).query({ entityRef: host }).expect(200);
  expect(byHost.body).toEqual({ items: [], pageInfo: {} });
});

it("filters denied hosts before pagination and rechecks access with a cursor", async () => {
  const { api, visible, addSection, seed } = await setup();
  const revokedHost = "component:default/other-host";
  const hiddenHost = "component:default/hidden-host";
  visible.add(revokedHost);
  for (const site of [host, revokedHost, hiddenHost]) await addSection(site, root, system);
  const updated = (day: number) => ({ updated_at: new Date(Date.UTC(2026, 0, day)) });
  await seed(hiddenHost, root, updated(4));
  const tied = (order: number) => ({
    ...updated(3),
    id: `01952fbc-7d40-7000-8000-00000000000${order}`,
  });
  const first = await seed(host, root, tied(3));
  await seed(revokedHost, root, tied(2));
  const last = await seed(host, root, tied(1));

  const page1 = await api.get(path).query({ entityRef: system, limit: 1 }).expect(200);
  expect(page1.body.items).toEqual([expect.objectContaining({ threadId: first })]);
  const cursor = page1.body.pageInfo.nextCursor as string;
  expect(cursor).toEqual(expect.any(String));
  await api.get(path).query({ entityRef: system, filter: "resolved", cursor }).expect(400);

  visible.delete(revokedHost);
  const page2 = await api.get(path).query({ entityRef: system, cursor, limit: 1 }).expect(200);
  expect(page2.body.items).toEqual([expect.objectContaining({ threadId: last })]);
  expect(page2.body.pageInfo).toEqual({});
});

it("distinguishes open, resolved and unanswered roots and counts only non-deleted replies", async () => {
  const { api, addSection, seed } = await setup();
  await addSection(host, root, system);
  const answered = await seed(host, root, { updated_at: new Date("2026-01-01T00:00:00Z") });
  await seed(host, root, {
    parent_id: answered,
    status: "resolved",
    updated_at: new Date("2026-01-03T00:00:00Z"),
  });
  const unanswered = await seed(host, root, { updated_at: new Date("2026-01-02T00:00:00Z") });
  await seed(host, root, { parent_id: unanswered, deleted_at: new Date() });
  const resolved = await seed(host, root, { status: "resolved" });
  await seed(host, root, { parent_id: resolved });
  await seed(host, root, { deleted_at: new Date() });

  const open = await api.get(path).query({ entityRef: system, filter: "open" }).expect(200);
  expect(open.body.items).toEqual([
    expect.objectContaining({ threadId: unanswered, status: "open", replyCount: 0 }),
    expect.objectContaining({ threadId: answered, status: "open", replyCount: 1 }),
  ]);
  const onlyUnanswered = await api
    .get(path)
    .query({ entityRef: system, filter: "unanswered" })
    .expect(200);
  expect(onlyUnanswered.body.items).toEqual([
    expect.objectContaining({ threadId: unanswered, replyCount: 0 }),
  ]);
  const onlyResolved = await api
    .get(path)
    .query({ entityRef: system, filter: "resolved" })
    .expect(200);
  expect(onlyResolved.body.items).toEqual([
    expect.objectContaining({ threadId: resolved, status: "resolved", replyCount: 1 }),
  ]);
});

it("requires comment-read permission before looking up host sites", async () => {
  const { api, addSection, catalog, permissions } = await setup({ commentRead: false });
  await addSection(host, root, system);
  await api.get(path).query({ entityRef: system }).expect(403);
  expect(permissions.authorize).toHaveBeenCalledWith([{ permission: rwCommentReadPermission }], {
    credentials,
  });
  expect(catalog.getEntitiesByRefs).not.toHaveBeenCalled();
});

it("fails closed if the catalog lookup fails", async () => {
  const { api, catalog, addSection, seed } = await setup();
  await addSection(host, root, system);
  await seed(host, root);
  catalog.getEntitiesByRefs.mockRejectedValue(new Error("unavailable"));
  const response = await api.get(path).query({ entityRef: system });
  expect(response.status).toBe(503);
});

it("is unavailable when comments are disabled", async () => {
  const { api } = await setup({ commentsEnabled: false });
  const response = await api.get(path).query({ entityRef: system });
  expect(response.status).toBe(404);
});

it("rejects invalid or unbounded queries", async () => {
  const { api } = await setup();
  for (const query of [
    {},
    { entityRef: "payments" },
    { entityRef: Array.from({ length: 51 }, () => system) },
    { entityRef: system, filter: "all" },
    { entityRef: system, limit: 101 },
    { entityRef: system, cursor: "bad" },
  ]) {
    const response = await api.get(path).query(query);
    expect(response.status).toBe(400);
  }
});
