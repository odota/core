import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPublicMatchesQuery,
  publicMatchParameters,
} from "../svc/api/requests/publicMatchParams.ts";

test("public matches retain their default sort, filters and page size", () => {
  const query = buildPublicMatchesQuery({});
  assert.equal(query.error, undefined);
  assert.deepEqual(query.values, [
    Number.MAX_SAFE_INTEGER,
    0,
    Number.MAX_SAFE_INTEGER,
    100,
  ]);
  assert.match(
    query.text!,
    /WHERE match_id < \$1\s+AND avg_rank_tier >= \$2\s+AND avg_rank_tier <= \$3/,
  );
  assert.match(query.text!, /ORDER BY match_id DESC\s+LIMIT \$4$/);
});

test("public match filters compose with the rank filters and cursor", () => {
  const query = buildPublicMatchesQuery({
    less_than_match_id: "123456",
    min_rank: "20",
    max_rank: "35",
    start_time_min: "1796730150",
    start_time_max: "1796794951",
    game_mode: "22",
    lobby_type: "7",
    limit: "25",
  });
  assert.equal(query.error, undefined);
  assert.deepEqual(
    query.values,
    [123456, 20, 35, 1796730150, 1796794951, 22, 7, 25],
  );
  assert.match(
    query.text!,
    /start_time >= \$4\s+AND start_time < \$5\s+AND game_mode = \$6\s+AND lobby_type = \$7\s+ORDER BY match_id DESC\s+LIMIT \$8$/,
  );
});

test("a one-sided time bound and zero-valued IDs use consecutive placeholders", () => {
  const query = buildPublicMatchesQuery({
    start_time_max: "1796794951",
    lobby_type: "0",
    limit: "1",
  });
  assert.equal(query.error, undefined);
  assert.deepEqual(query.values?.slice(3), [1796794951, 0, 1]);
  assert.match(
    query.text!,
    /start_time < \$4\s+AND lobby_type = \$5\s+ORDER BY match_id DESC\s+LIMIT \$6$/,
  );
});

test("new query parameters reject invalid, out-of-range and duplicate values", () => {
  for (const filter of [
    { start_time_min: "-1" },
    { start_time_max: "9007199254740992" },
    { game_mode: "22.5" },
    { game_mode: "2e1" },
    { lobby_type: "" },
    { lobby_type: ["7", "8"] },
    { lobby_type: "2147483648" },
    { limit: "0" },
    { limit: "101" },
  ]) {
    assert.ok(buildPublicMatchesQuery(filter).error, JSON.stringify(filter));
  }
});

test("empty and reversed time intervals are rejected", () => {
  for (const start of ["100", "101"]) {
    assert.equal(
      buildPublicMatchesQuery({ start_time_min: start, start_time_max: "100" })
        .error,
      "start_time_min must be less than start_time_max",
    );
  }
});

test("the OpenAPI parameters describe the filter bounds and page limit", () => {
  assert.deepEqual(
    publicMatchParameters.map(({ name }) => name),
    ["start_time_min", "start_time_max", "game_mode", "lobby_type", "limit"],
  );
  const limit = publicMatchParameters.find(({ name }) => name === "limit");
  assert.deepEqual(limit?.schema, {
    type: "integer",
    minimum: 1,
    maximum: 100,
    default: 100,
  });
});
