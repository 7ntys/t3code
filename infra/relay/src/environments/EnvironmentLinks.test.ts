import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { PgDialect } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

describe("EnvironmentLinks", () => {
  it.effect("revokes only the active link owned by the requesting user", () => {
    const updateValues: Array<Record<string, unknown>> = [];
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      update: (table: unknown) => {
        expect(table).toBe(relayEnvironmentLinks);
        return {
          set: (values: Record<string, unknown>) => {
            updateValues.push(values);
            return {
              where: (condition: unknown) => {
                whereConditions.push(condition);
                return {
                  returning: () => {
                    return Effect.succeed([{ environmentId: "env-1" }]);
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(updateValues).toHaveLength(1);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(typeof updateValues[0]?.revokedAt).toBe("string");
      expect(whereConditions).toHaveLength(1);

      const dialect = new PgDialect();
      const query = dialect.sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect(
    "prunes links revoked over 30 days ago unless their tunnel teardown is still owed",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-06-01T00:00:00.000Z");
        yield* TestClock.setTime(now);
        const daysAgo = (days: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));
        const { db, layer } = yield* makePgliteRelayDb;
        const link = (environmentId: string, revokedAt: string | null) => ({
          userId: "user-1",
          environmentId,
          environmentPublicKey: "key-1",
          endpointHttpBaseUrl: "https://environment.test",
          endpointWsBaseUrl: "wss://environment.test",
          endpointProviderKind: "cloudflare_tunnel",
          revokedAt,
          createdAt: daysAgo(90),
          updatedAt: revokedAt ?? daysAgo(90),
        });
        yield* Effect.promise(() =>
          db
            .insert(relayEnvironmentLinks)
            .values([
              link("old-revoked", daysAgo(31)),
              link("owed-teardown", daysAgo(31)),
              link("recently-revoked", daysAgo(29)),
              link("active", null),
            ]),
        );
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-1",
            environmentId: "owed-teardown",
            hostname: "owed.example",
            tunnelName: "owed-tunnel",
            createdAt: daysAgo(90),
            updatedAt: daysAgo(40),
          }),
        );
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layer))),
        );

        expect(yield* links.pruneRevoked).toBe(1);
        const remaining = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
        expect(remaining.map((row) => row.environmentId).toSorted()).toEqual([
          "active",
          "owed-teardown",
          "recently-revoked",
        ]);
      }),
  );

  it.effect(
    "loads an active link together with its managed allocation in a single joined lookup",
    () =>
      Effect.gen(function* () {
        const now = "2026-06-01T00:00:00.000Z";
        const { db, layer } = yield* makePgliteRelayDb;
        yield* Effect.promise(() =>
          db.insert(relayEnvironmentLinks).values([
            {
              userId: "user-1",
              environmentId: "env-with-alloc",
              environmentLabel: "With Alloc",
              environmentPublicKey: "key-1",
              endpointHttpBaseUrl: "https://alloc.example.test/",
              endpointWsBaseUrl: "wss://alloc.example.test/ws",
              endpointProviderKind: "cloudflare_tunnel",
              revokedAt: null,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: "user-1",
              environmentId: "env-no-alloc",
              environmentLabel: "",
              environmentPublicKey: "key-2",
              endpointHttpBaseUrl: "https://noalloc.example.test/",
              endpointWsBaseUrl: "wss://noalloc.example.test/ws",
              endpointProviderKind: "cloudflare_tunnel",
              revokedAt: null,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: "user-1",
              environmentId: "env-revoked",
              environmentLabel: "Revoked",
              environmentPublicKey: "key-3",
              endpointHttpBaseUrl: "https://revoked.example.test/",
              endpointWsBaseUrl: "wss://revoked.example.test/ws",
              endpointProviderKind: "cloudflare_tunnel",
              revokedAt: now,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: "user-1",
              environmentId: "env-released",
              environmentLabel: "Released",
              environmentPublicKey: "key-4",
              endpointHttpBaseUrl: "https://released.example.test/",
              endpointWsBaseUrl: "wss://released.example.test/ws",
              endpointProviderKind: "cloudflare_tunnel",
              revokedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ]),
        );
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values([
            {
              userId: "user-1",
              environmentId: "env-with-alloc",
              hostname: "alloc.example.test",
              tunnelId: "tunnel-1",
              tunnelName: "t3-tunnel-1",
              dnsRecordId: "dns-1",
              readyAt: now,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
              generation: 2,
              createdAt: now,
              updatedAt: now,
            },
            {
              // Same environmentId under a different user must never join to user-1's link.
              userId: "user-2",
              environmentId: "env-no-alloc",
              hostname: "other-user.example.test",
              tunnelId: "tunnel-other",
              tunnelName: "t3-tunnel-other",
              dnsRecordId: "dns-other",
              readyAt: now,
              generation: 1,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: "user-1",
              environmentId: "env-released",
              hostname: "released.example.test",
              tunnelId: null,
              tunnelName: "t3-tunnel-released",
              dnsRecordId: null,
              readyAt: null,
              tunnelReleasedAt: now,
              generation: 3,
              createdAt: now,
              updatedAt: now,
            },
            {
              userId: "user-1",
              environmentId: "env-revoked",
              hostname: "revoked.example.test",
              tunnelName: "t3-tunnel-revoked",
              createdAt: now,
              updatedAt: now,
            },
          ]),
        );
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layer))),
        );

        const withAlloc = yield* links.getForUserWithAllocation!({
          userId: "user-1",
          environmentId: "env-with-alloc",
        });
        expect(withAlloc.link).toMatchObject({
          environmentId: "env-with-alloc",
          label: "With Alloc",
          environmentPublicKey: "key-1",
        });
        expect(withAlloc.allocation).toMatchObject({
          hostname: "alloc.example.test",
          tunnelId: "tunnel-1",
          dnsRecordId: "dns-1",
          generation: 2,
        });

        const withoutAlloc = yield* links.getForUserWithAllocation!({
          userId: "user-1",
          environmentId: "env-no-alloc",
        });
        expect(withoutAlloc.link).toMatchObject({
          environmentId: "env-no-alloc",
          label: "env-no-alloc",
        });
        expect(withoutAlloc.allocation).toBeNull();

        const released = yield* links.getForUserWithAllocation!({
          userId: "user-1",
          environmentId: "env-released",
        });
        expect(released.link).toMatchObject({
          environmentId: "env-released",
          label: "Released",
        });
        expect(released.allocation).toMatchObject({
          hostname: "released.example.test",
          tunnelId: null,
          tunnelReleasedAt: now,
          generation: 3,
        });

        const revoked = yield* links.getForUserWithAllocation!({
          userId: "user-1",
          environmentId: "env-revoked",
        });
        expect(revoked).toEqual({ link: null, allocation: null });
      }),
  );
});
