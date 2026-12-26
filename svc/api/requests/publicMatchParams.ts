const defaultLimit = 100;
const maxCategoryId = 2147483647;

const filters = [
  {
    name: "start_time_min",
    condition: "start_time >=",
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: "Earliest match start time, inclusive, in Unix seconds.",
  },
  {
    name: "start_time_max",
    condition: "start_time <",
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
    description: "Latest match start time, exclusive, in Unix seconds.",
  },
  {
    name: "game_mode",
    condition: "game_mode =",
    minimum: 0,
    maximum: maxCategoryId,
    description: "Match game mode ID.",
  },
  {
    name: "lobby_type",
    condition: "lobby_type =",
    minimum: 0,
    maximum: maxCategoryId,
    description: "Match lobby type ID.",
  },
  {
    name: "limit",
    condition: null,
    minimum: 1,
    maximum: defaultLimit,
    description: "Maximum number of matches to return. Defaults to 100.",
  },
] as const;

export const publicMatchParameters = filters.map(
  ({ name, description, minimum, maximum }) => ({
    name,
    in: "query",
    required: false,
    description,
    schema: {
      type: "integer",
      minimum,
      maximum,
      ...(name === "limit" ? { default: defaultLimit } : {}),
    },
  }),
);

export function buildPublicMatchesQuery(query: Record<string, unknown>) {
  // Keep the existing rank defaults, clamps and match ID cursor behavior.
  const values = [
    Number(query.less_than_match_id) || Number.MAX_SAFE_INTEGER,
    Math.min(Number(query.min_rank), 75) || 0,
    Math.max(Number(query.max_rank), 15) || Number.MAX_SAFE_INTEGER,
  ];
  const predicates = [
    "match_id < $1",
    "avg_rank_tier >= $2",
    "avg_rank_tier <= $3",
  ];
  let limit = defaultLimit;
  let start: number | undefined;
  let end: number | undefined;
  for (const { name, condition, minimum, maximum } of filters) {
    const raw = query[name];
    if (raw === undefined) continue;
    const value =
      typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      return {
        error: `${name} must be an integer between ${minimum} and ${maximum}`,
      };
    }
    if (name === "start_time_min") start = value;
    if (name === "start_time_max") end = value;
    if (condition === null) {
      limit = value;
    } else {
      predicates.push(`${condition} $${values.push(value)}`);
    }
  }
  if (start !== undefined && end !== undefined && start >= end) {
    return { error: "start_time_min must be less than start_time_max" };
  }
  values.push(limit);
  return {
    text: `SELECT * FROM public_matches
      WHERE ${predicates.join("\n      AND ")}
      ORDER BY match_id DESC
      LIMIT $${values.length}`,
    values,
  };
}
