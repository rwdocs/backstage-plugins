import * as http from "http";
import express from "express";
import request from "supertest";
import { mockServices, TestDatabases } from "@backstage/backend-test-utils";
import { resolvePackagePath } from "@backstage/backend-plugin-api";
import { AuthorizeResult } from "@backstage/plugin-permission-common";
import { LatestChangesStore } from "./LatestChangesStore";
import { SectionsReader } from "../siteIndex/SectionsReader";
import { MiddlewareFactory } from "@backstage/backend-defaults/rootHttpRouter";
import { createLatestChangesRouter } from "./latestChangesRouter";
import { encodeLatestChangesCursor } from "./latestChangesCursor";

// All servers are registered here and torn down after each test.
const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers.length = 0;
});

async function buildApp(
  store: Pick<LatestChangesStore, "latestChangesPage" | "hasAnyDated">,
  options?: {
    permissions: ReturnType<typeof mockServices.permissions>;
    sections: Pick<SectionsReader, "siteRefs">;
  },
): Promise<http.Server> {
  const app = express();
  app.use(
    createLatestChangesRouter({
      httpAuth: mockServices.httpAuth(),
      permissions: options?.permissions ?? mockServices.permissions(),
      sections: options?.sections ?? { siteRefs: async () => ["component:default/s"] },
      store: store as LatestChangesStore,
    }),
  );
  app.use(
    MiddlewareFactory.create({
      logger: mockServices.logger.mock(),
      config: mockServices.rootConfig(),
    }).error(),
  );

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, () => r()));
  servers.push(server);
  return server;
}

describe("createLatestChangesRouter", () => {
  const databases = TestDatabases.create({ ids: ["SQLITE_3"] });
  it("returns items + hasAnyDated and no cursor when the page is not full", async () => {
    const store = {
      latestChangesPage: jest.fn().mockResolvedValue({
        rows: [
          {
            site_ref: "component:default/s",
            section_ref: "component:default/s",
            subpath: "guides/a",
            title: "A",
            last_modified: 1_700_000_000_000,
            entity_ref: "component:default/owner",
            section_path: "docs",
          },
        ],
        hasMore: false,
      }),
      hasAnyDated: jest.fn().mockResolvedValue(true),
    };
    const server = await buildApp(store);
    const res = await request(server).get("/pages/latest");
    expect(res.status).toBe(200);
    expect(res.body.hasAnyDated).toBe(true);
    expect(res.body.items).toEqual([
      {
        entityRef: "component:default/owner",
        viewerPath: "docs/guides/a",
        title: "A",
        lastModified: new Date(1_700_000_000_000).toISOString(),
      },
    ]);
    expect(res.body.pageInfo).toEqual({});
  });

  it("emits a nextCursor when the page is full", async () => {
    const store = {
      latestChangesPage: jest.fn().mockResolvedValue({
        rows: [
          {
            site_ref: "component:default/s",
            section_ref: "component:default/s",
            subpath: "a",
            title: "A",
            last_modified: 1000,
            entity_ref: "component:default/o",
            section_path: "",
          },
        ],
        hasMore: true,
      }),
      hasAnyDated: jest.fn().mockResolvedValue(true),
    };
    const server = await buildApp(store);
    const res = await request(server).get("/pages/latest?limit=1");
    expect(res.status).toBe(200);
    expect(res.body.pageInfo.nextCursor).toEqual(expect.any(String));
  });

  it("clamps limit above the max", async () => {
    const latestChangesPage = jest.fn().mockResolvedValue({ rows: [], hasMore: false });
    const store = { latestChangesPage, hasAnyDated: jest.fn().mockResolvedValue(false) };
    const server = await buildApp(store);
    await request(server).get("/pages/latest?limit=9999");
    expect(latestChangesPage).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));
  });

  it("decodes a real cursor and passes its lastKey to the store", async () => {
    const latestChangesPage = jest.fn().mockResolvedValue({ rows: [], hasMore: false });
    const store = { latestChangesPage, hasAnyDated: jest.fn().mockResolvedValue(true) };
    const server = await buildApp(store);
    const cursor = encodeLatestChangesCursor({
      lastKey: [1_700_000_000_000, "component:default/s", "component:default/s", "guides/a"],
    });
    await request(server).get(`/pages/latest?cursor=${encodeURIComponent(cursor)}`);
    expect(latestChangesPage).toHaveBeenCalledWith(
      expect.objectContaining({
        lastKey: [1_700_000_000_000, "component:default/s", "component:default/s", "guides/a"],
      }),
    );
  });

  it("checks scoped dated rows even when a cursor is present", async () => {
    const hasAnyDated = jest.fn().mockResolvedValue(false);
    const store = {
      latestChangesPage: jest.fn().mockResolvedValue({ rows: [], hasMore: false }),
      hasAnyDated,
    };
    const server = await buildApp(store);
    const cursor = encodeLatestChangesCursor({
      lastKey: [1_700_000_000_000, "component:default/s", "component:default/s", "guides/a"],
    });
    const res = await request(server).get(`/pages/latest?cursor=${encodeURIComponent(cursor)}`);
    expect(res.body.hasAnyDated).toBe(false);
    expect(hasAnyDated).toHaveBeenCalledWith(["component:default/s"]);
  });

  it("filters before pagination and rechecks access on each request", async () => {
    const knex = await databases.init("SQLITE_3");
    await knex.migrate.latest({
      directory: resolvePackagePath("@rwdocs/backstage-plugin-rw-backend", "migrations"),
    });
    const allowed = "component:default/allowed";
    const denied = "component:default/denied";
    for (const site of [allowed, denied]) {
      await knex("sections").insert({
        site_ref: site,
        section_ref: site,
        section_path: "",
        parent_section_ref: null,
        entity_ref: site,
        entity_owner_ref: null,
      });
    }
    for (const [site, subpath, lm] of [
      [denied, "secret", 3000],
      [allowed, "first", 2000],
      [allowed, "second", 1000],
    ] as const) {
      await knex("pages").insert({
        site_ref: site,
        section_ref: site,
        subpath,
        title: subpath,
        last_modified: lm,
      });
    }
    let allow = true;
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockImplementation(async (requests) =>
      requests.map(({ resourceRef }) => ({
        result: allow && resourceRef === allowed ? AuthorizeResult.ALLOW : AuthorizeResult.DENY,
      })),
    );
    const server = await buildApp(new LatestChangesStore(knex), {
      permissions,
      sections: new SectionsReader(knex),
    });
    const first = await request(server).get("/pages/latest?limit=1");
    expect(first.status).toBe(200);
    expect(first.body.items.map((item: { title: string }) => item.title)).toEqual(["first"]);
    expect(first.body.hasAnyDated).toBe(true);
    const cursor = first.body.pageInfo.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const second = await request(server).get(
      `/pages/latest?limit=1&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(second.body.items.map((item: { title: string }) => item.title)).toEqual(["second"]);
    expect(second.body.pageInfo).toEqual({});
    allow = false;
    const revoked = await request(server).get(`/pages/latest?cursor=${encodeURIComponent(cursor)}`);
    expect(revoked.body.items).toEqual([]);
    expect(revoked.body.hasAnyDated).toBe(false);
    const empty = await request(server).get("/pages/latest");
    expect(empty.body.items).toEqual([]);
    expect(empty.body.hasAnyDated).toBe(false);
  });

  it("rejects a malformed cursor with 400", async () => {
    const store = {
      latestChangesPage: jest.fn().mockResolvedValue({ rows: [], hasMore: false }),
      hasAnyDated: jest.fn().mockResolvedValue(false),
    };
    const server = await buildApp(store);
    const res = await request(server).get("/pages/latest?cursor=%%%bad%%%");
    expect(res.status).toBe(400);
  });
});
