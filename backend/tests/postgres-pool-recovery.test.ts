import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Pool } from "pg";
import { bootstrapDatabase } from "../src/infrastructure/db/postgres-database.js";
import type { BackendEnv } from "../src/app/config/env.js";
import type { Logger } from "../src/shared/observability/logger.js";

const env = {
  POSTGRES_URL: "postgresql://test:test@127.0.0.1:1/test",
  POSTGRES_SSL: false,
} as BackendEnv;

test("idle connection errors do not crash the process and later queries still work", async () => {
  const pools: Pool[] = [];
  const query = mock.method(Pool.prototype, "query", function (this: Pool) {
    pools.push(this);
    return Promise.resolve({ rows: [] });
  });
  const errors: unknown[][] = [];
  const logger = {
    info() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  } as unknown as Logger;
  const db = bootstrapDatabase(env, logger);
  try {
    await db.client.ping();
    const disconnect = Object.assign(new Error("sensitive connection details"), { code: "57P01" });
    assert.doesNotThrow(() => pools[0].emit("error", disconnect));
    assert.doesNotThrow(() => pools[0].emit("error", new Error("another disconnect")));
    await db.client.ping();
    assert.equal(query.mock.callCount(), 2);
    assert.equal(errors.length, 2);
    assert.equal(errors[0][0], "database.pool.connection_error");
    assert.equal((errors[0][1] as { code: string }).code, "57P01");
    assert.equal((errors[1][1] as { code: string }).code, "UNKNOWN");
    assert.ok(!JSON.stringify(errors).includes("sensitive"));
  } finally {
    await db.close();
    query.mock.restore();
  }
});

test("failed SQL is rejected without replay and subsequent queries can recover", async () => {
  const failure = new Error("connection terminated");
  let fail = true;
  const query = mock.method(Pool.prototype, "query", function () {
    return fail ? Promise.reject(failure) : Promise.resolve({ rows: [{ value: 1 }] });
  });
  const db = bootstrapDatabase(env, { info() {}, error() {} } as unknown as Logger);
  try {
    await assert.rejects(db.client.query("select 1"), (error) => error === failure);
    assert.equal(query.mock.callCount(), 1);
    fail = false;
    assert.deepEqual(await db.client.query("select 1"), [{ value: 1 }]);
    assert.equal(query.mock.callCount(), 2);
  } finally {
    await db.close();
    query.mock.restore();
  }
});
