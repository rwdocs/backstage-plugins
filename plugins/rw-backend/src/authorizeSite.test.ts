import { once } from "node:events";
import express from "express";
import { MiddlewareFactory } from "@backstage/backend-defaults/rootHttpRouter";
import { mockCredentials, mockServices } from "@backstage/backend-test-utils";
import { ConfigReader } from "@backstage/config";
import { catalogEntityReadPermission } from "@backstage/plugin-catalog-common/alpha";
import {
  AuthorizeResult,
  PermissionClient,
  type EvaluatePermissionRequestBatch,
} from "@backstage/plugin-permission-common";
import { authorizeReadableSites, SiteAuthorizer } from "./authorizeSite";

const SITE = "default/component/arch";
const OTHER_SITE = "default/component/billing";

const alice = mockCredentials.user("user:default/alice");
const bob = mockCredentials.user("user:default/bob");

// The authorizer only forwards the request to httpAuth, which is mocked here.
const req = {} as Parameters<SiteAuthorizer["assertReadable"]>[0];

function makeAuthorizer(
  options: {
    decisions?: unknown;
    credentials?: typeof alice;
    now?: () => number;
  } = {},
) {
  const authorize = jest
    .fn()
    .mockResolvedValue(options.decisions ?? [{ result: AuthorizeResult.ALLOW }]);
  const fail = jest.fn();
  const createEvent = jest.fn().mockResolvedValue({ fail, success: jest.fn() });
  const credentials = jest.fn().mockResolvedValue(options.credentials ?? alice);

  const authorizer = new SiteAuthorizer({
    permissions: { authorize, authorizeConditional: jest.fn() } as never,
    httpAuth: mockServices.httpAuth.mock({ credentials }),
    auditor: { createEvent } as never,
    now: options.now,
  });
  return { authorizer, authorize, createEvent, fail, credentials };
}

describe("authorizeReadableSites", () => {
  const refs = ["component:default/arch", "component:default/billing"];

  it("uses a single site-entity batch with the caller's credentials", async () => {
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockResolvedValue([
      { result: AuthorizeResult.DENY },
      { result: AuthorizeResult.ALLOW },
    ]);
    await expect(authorizeReadableSites(permissions, alice, refs)).resolves.toEqual([refs[1]]);
    expect(permissions.authorize).toHaveBeenCalledTimes(1);
    expect(permissions.authorize).toHaveBeenCalledWith(
      refs.map((resourceRef) => ({ permission: catalogEntityReadPermission, resourceRef })),
      { credentials: alice },
    );
  });

  it.each([
    { limit: "100kb", retries: false },
    { limit: "8kb", retries: true },
  ])(
    "authorizes a large site list over HTTP with a $limit JSON limit",
    async ({ limit, retries }) => {
      const siteRefs = Array.from(
        { length: 600 },
        (_, i) => `component:default/documentation-site-${i}`,
      );
      const allowed = new Set(siteRefs.filter((_, i) => i % 3 !== 0));
      const app = express();
      const statuses: number[] = [];
      app.use((_req, res, next) => {
        res.on("finish", () => statuses.push(res.statusCode));
        next();
      });
      app.use(express.json({ limit }));
      app.post("/authorize", (request, res) => {
        const { items: queries } = request.body as EvaluatePermissionRequestBatch;
        const items = queries.map(({ id, resourceRef }) => ({
          id,
          result:
            typeof resourceRef === "string" && allowed.has(resourceRef)
              ? AuthorizeResult.ALLOW
              : AuthorizeResult.DENY,
        }));
        res.json({ items });
      });
      app.use(
        MiddlewareFactory.create({
          logger: mockServices.logger.mock(),
          config: mockServices.rootConfig(),
        }).error(),
      );

      const server = app.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test listener");
        const client = new PermissionClient({
          config: new ConfigReader({ permission: { enabled: true } }),
          discovery: { getBaseUrl: async () => `http://127.0.0.1:${address.port}` },
        });
        const permissions = mockServices.permissions.mock({
          authorize: (requests) => client.authorize(requests),
        });

        await expect(authorizeReadableSites(permissions, alice, siteRefs)).resolves.toEqual([
          ...allowed,
        ]);
        expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(1);
        expect(statuses.includes(413)).toBe(retries);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("fails closed when the response cannot be matched to the batch", async () => {
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockResolvedValue([{ result: AuthorizeResult.ALLOW }]);
    await expect(authorizeReadableSites(permissions, alice, refs)).resolves.toEqual([]);
  });
});

describe("SiteAuthorizer", () => {
  it("authorizes catalog entity read against the site entity the path names, as the caller", async () => {
    const { authorizer, authorize } = makeAuthorizer();

    await authorizer.assertReadable(req, SITE);

    expect(authorize).toHaveBeenCalledWith(
      [{ permission: catalogEntityReadPermission, resourceRef: "component:default/arch" }],
      // The caller's own credentials, not the plugin's service identity — a service principal is
      // always ALLOWed, so authorizing as one would make the gate a no-op.
      { credentials: alice },
    );
  });

  it("accepts limited credentials for file reads", async () => {
    const { authorizer, credentials } = makeAuthorizer();
    await authorizer.assertReadable(req, SITE, { allowLimitedAccess: true });
    expect(credentials).toHaveBeenCalledWith(req, { allowLimitedAccess: true });
  });

  it("checks credential access even when a file read cached an allow", async () => {
    const { authorizer, credentials, authorize } = makeAuthorizer();
    await authorizer.assertReadable(req, SITE, { allowLimitedAccess: true });
    credentials.mockRejectedValue(new Error("Limited credentials not allowed"));

    await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow(
      "Limited credentials not allowed",
    );
    expect(credentials).toHaveBeenLastCalledWith(req, undefined);
    expect(authorize).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["DENY", [{ result: AuthorizeResult.DENY }]],
    ["CONDITIONAL", [{ result: AuthorizeResult.CONDITIONAL }]],
    ["no decision at all", []],
  ])("refuses on %s — only an outright ALLOW may serve docs", async (_name, decisions) => {
    const { authorizer } = makeAuthorizer({ decisions });

    await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow(
      "No documentation site found for entity: default/component/arch",
    );
  });

  it("propagates a permission-backend failure rather than failing open", async () => {
    const { authorizer, authorize } = makeAuthorizer();
    authorize.mockRejectedValue(new Error("permission backend down"));

    await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow("permission backend down");
  });

  describe("auditing", () => {
    it("audits a denial, so an operator can tell a refusal from a missing site", async () => {
      const { authorizer, createEvent, fail } = makeAuthorizer({
        decisions: [{ result: AuthorizeResult.DENY }],
      });

      await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow();

      expect(createEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: "site-read", meta: { siteEntityPath: SITE } }),
      );
      expect(fail).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.objectContaining({ name: "NotFoundError" }) }),
      );
    });

    it("does not audit an allowed read", async () => {
      const { authorizer, createEvent } = makeAuthorizer();

      await authorizer.assertReadable(req, SITE);

      expect(createEvent).not.toHaveBeenCalled();
    });

    it("audits a denial once per cache window, so a retrying client cannot flood the audit log", async () => {
      const { authorizer, createEvent } = makeAuthorizer({
        decisions: [{ result: AuthorizeResult.DENY }],
        now: () => 1000,
      });

      await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow();
      await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow();

      expect(createEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe("decision caching", () => {
    it("reuses a decision for the same caller and site instead of re-authorizing", async () => {
      const { authorizer, authorize } = makeAuthorizer({ now: () => 1000 });

      await authorizer.assertReadable(req, SITE);
      await authorizer.assertReadable(req, SITE);
      await authorizer.assertReadable(req, SITE);

      expect(authorize).toHaveBeenCalledTimes(1);
    });

    it("re-authorizes once the decision expires, so a revoked permission takes effect", async () => {
      let clock = 1000;
      const { authorizer, authorize } = makeAuthorizer({ now: () => clock });

      await authorizer.assertReadable(req, SITE);
      clock += 5_001;
      await authorizer.assertReadable(req, SITE);

      expect(authorize).toHaveBeenCalledTimes(2);
    });

    it("does not reuse one caller's decision for another", async () => {
      const { authorizer, authorize, credentials } = makeAuthorizer({ now: () => 1000 });

      await authorizer.assertReadable(req, SITE);
      credentials.mockResolvedValue(bob);
      await authorizer.assertReadable(req, SITE);

      expect(authorize).toHaveBeenCalledTimes(2);
    });

    it("does not reuse a decision across sites", async () => {
      const { authorizer, authorize } = makeAuthorizer({ now: () => 1000 });

      await authorizer.assertReadable(req, SITE);
      await authorizer.assertReadable(req, OTHER_SITE);

      expect(authorize).toHaveBeenCalledTimes(2);
    });

    it("caches a denial as well as an allow", async () => {
      const { authorizer, authorize } = makeAuthorizer({
        decisions: [{ result: AuthorizeResult.DENY }],
        now: () => 1000,
      });

      await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow();
      await expect(authorizer.assertReadable(req, SITE)).rejects.toThrow();

      expect(authorize).toHaveBeenCalledTimes(1);
    });
  });
});
