/**
 * Regression test for "database is locked": Papra commits in
 * journal_mode=delete take an exclusive lock, and a reader without a busy
 * timeout dies with SQLITE_BUSY the moment they overlap. `openReadOnly` must
 * wait the lock out instead.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PapraReader, openReadOnly } from "#~/papra/index.ts";
import { config } from "#~/testing/helpers.ts";

describe("openReadOnly", () => {
  it("waits out a writer's exclusive lock instead of throwing SQLITE_BUSY", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "papra-test-")), "db.sqlite");
    const setup = new DatabaseSync(dbPath);
    setup.exec("pragma journal_mode=delete; create table t (id integer); insert into t values (1)");
    setup.close();

    // A separate process holds an exclusive lock for ~300ms, like Papra
    // mid-commit. Same-process connections cannot contend, hence the spawn.
    const writer = spawn(process.execPath, [
      "-e",
      `const {DatabaseSync}=require("node:sqlite");
       const db=new DatabaseSync(${JSON.stringify(dbPath)});
       db.exec("begin exclusive; insert into t values (2)");
       console.log("locked");
       setTimeout(()=>{db.exec("commit");db.close();},300);`,
    ]);
    await new Promise<void>((resolve, reject) => {
      writer.stdout.once("data", () => resolve());
      writer.once("error", reject);
      writer.once("exit", (code) => reject(new Error(`writer exited early (${code})`)));
    });

    const reader = openReadOnly(dbPath);
    try {
      // Throws "database is locked" here if openReadOnly loses its timeout.
      const row = reader.prepare("select count(*) as n from t").get() as { n: number };
      assert.equal(row.n, 2);
    } finally {
      reader.close();
      writer.kill();
    }
  });
});

describe("nameTaken", () => {
  it("sees live documents of the same organization only, never the document itself", () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "papra-test-")), "db.sqlite");
    const setup = new DatabaseSync(dbPath);
    setup.exec(
      "create table documents (id text, organization_id text, is_deleted integer, name text);" +
        "insert into documents values ('a', 'org_test', 0, 'live.pdf'), ('b', 'org_test', 1, 'trashed.pdf')," +
        " ('c', 'org_other', 0, 'elsewhere.pdf')",
    );
    setup.close();
    const reader = new PapraReader(
      config((draft) => {
        draft.papra.dbPath = dbPath;
      }),
    );
    assert.equal(reader.nameTaken("live.pdf", "z"), true);
    assert.equal(reader.nameTaken("live.pdf", "a"), false, "its own name is not a collision");
    assert.equal(reader.nameTaken("trashed.pdf", "z"), false);
    assert.equal(reader.nameTaken("elsewhere.pdf", "z"), false);
  });
});
