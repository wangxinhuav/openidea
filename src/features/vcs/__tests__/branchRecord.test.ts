import { describe, expect, it } from "vitest";
import { scanChanges } from "../branchScan";
import { initialData, mergeLabel } from "../branchRecord";
import type { Branch, RecordedMerge } from "@/bindings";
const scan = (path: string, before: string, after: string) =>
  scanChanges({ path, kind: "modified", oldPath: null }, before, after);
describe("branch development records", () => {
  it("compares controller mappings and signatures, ignoring comments and method bodies", () => {
    const header = '@RequestMapping(path="/orders/")\npublic class Orders {\n';
    const before =
      header +
      '@PostMapping("/ship") public void ship(String id) {}\n@GetMapping public void list(){}\n@DeleteMapping("/old") void old(){} }';
    const after =
      header +
      '@PostMapping("/ship") public void ship(int id) {}\n@GetMapping public void list(){ log(); }\n// @DeleteMapping("/fake")\n@RequestMapping(value={"/status","/progress"}, method=RequestMethod.GET) void state(){} }';
    expect(scan("Orders.java", before, after).map((f) => [f.label, f.change])).toEqual([
      ["POST /orders/ship", "modified"],
      ["DELETE /orders/old", "deleted"],
      ["GET /orders/status", "added"],
      ["GET /orders/progress", "added"],
    ]);
  });
  it("reports DDL and distinguishes entity and mapper clues", () => {
    const sql =
      "-- DROP TABLE ignored;\nALTER TABLE orders ADD COLUMN paid decimal(12,2), DROP COLUMN flag; CREATE TABLE audit (id int, name varchar(40), PRIMARY KEY(id));";
    expect(scan("V1__add.sql", "", sql).map((f) => f.label)).toEqual([
      "ADD orders.paid",
      "DROP orders.flag",
      "CREATE TABLE audit",
      "ADD audit.id",
      "ADD audit.name",
    ]);
    const fields = scan(
      "Order.java",
      "",
      '@TableName("orders") class Order { @TableField("paid_flag") private int paid; @TableField(exist = false) private String display; private static final int CONST = 0; }',
    );
    expect(fields).toMatchObject([{ label: "orders.paid_flag", area: "candidate" }]);
    expect(scan("Mapper.xml", "", '<mapper><result column="paid_flag" property="paid" /></mapper>')).toMatchObject([
      { area: "candidate", label: "paid_flag" },
    ]);
    expect(scan("db.xml", "", '<addColumn tableName="orders"><column name="age"/></addColumn>')).toMatchObject([
      { area: "schema", label: "addColumn orders age" },
    ]);
  });
  it("keeps secrets out of configuration results", () => {
    const result = scan("application-test.yml", "spring:\n  password: old", "spring:\n  password: new-secret");
    expect(result).toMatchObject([{ label: "spring.password", change: "modified" }]);
    expect(JSON.stringify(result)).not.toContain("new-secret");
  });
  it("keeps the recorded source separate from a manually chosen comparison", () => {
    const record = { source: "refs/heads/dev", start: "abcdef", inferred: false, data: null };
    const refs = [
      { name: "main", remote: false },
      { name: "dev", remote: false },
    ] as Branch[];
    expect(initialData(record, refs).base).toBe("refs/heads/dev");
    expect(initialData({ ...record, data: JSON.stringify({ base: "refs/heads/main" }) }, refs).base).toBe(
      "refs/heads/main",
    );
    expect(initialData(record, []).base).toBe("");
  });
  it("does not assign a historical branch name based solely on a matching tip", () => {
    const merge: RecordedMerge = {
      subject: "Merge branch 'fix' into feature",
      commit: "abcdef",
      timestamp: "111",
      fastForward: false,
      parents: ["123456789"],
    };
    expect(mergeLabel(merge, [])).toBe("fix");
    expect(mergeLabel({ ...merge, subject: "custom" }, [])).toContain("12345678");
    expect(mergeLabel({ ...merge, subject: "origin/dev", fastForward: true }, [])).toBe("origin/dev");
  });
});
