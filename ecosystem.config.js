/**
 * PM2 configuration file
 */
import { loadEnvFile } from "node:process";
import os from "node:os";

try {
  loadEnvFile();
} catch (e) {
  console.log(e);
}

const dev = process.env.NODE_ENV === "development";
const prod = process.env.NODE_ENV === "production";

let arr = [
  // Services in non-backend groups are deployed separately
  {
    name: "autoprofiler",
    group: "backend",
    monitor: true,
  },
  {
    name: "autofullhistory",
    group: "backend",
    monitor: true,
  },
  {
    name: "autommr",
    group: "backend",
    monitor: true,
  },
  // {
  //   name: "autoreconcile",
  //   group: "backend",
  // },
  {
    name: "web",
    group: "backend",
    exec_mode: prod ? "cluster" : undefined,
    instances: prod ? 12 : undefined,
  },
  // One local instance of retriever for getting player profiles since this isn't rate limited
  {
    name: "retriever",
    group: "backend",
    env: {
      // Clear registry host since we don't need to register local service
      SERVICE_REGISTRY_HOST: "",
    },
  },
  {
    name: "gcdata",
    group: "backend",
  },
  {
    // Requests and inserts replay parse data. Note this is different from parseServer which is in Java and runs externally
    name: "parser",
    group: "backend",
  },
  {
    name: "fullhistory",
    group: "backend",
  },
  {
    name: "apiadmin",
    group: "backend",
    monitor: true,
  },
  {
    name: "mmr",
    group: "backend",
    env: {
      // Use the local retriever instance
      USE_SERVICE_REGISTRY: "",
    },
  },
  {
    name: "profiler",
    group: "backend",
  },
  {
    name: "scanner",
    group: "backend",
  },
  {
    // Secondary scanner that runs behind and picks up matches previously missing
    name: "scanner2",
    // Sets ROLE since this defaults to using name
    role_override: "scanner",
    group: "backend",
    env: {
      SCANNER_OFFSET: "50000",
    },
  },
  {
    name: "inserter",
    group: "backend",
    env: {
      POSTGRES_MAX_CONNECTIONS: "100",
      CLICKHOUSE_MAX_CONNECTIONS: "75",
      INSERTER_PARALLELISM: "75",
    },
  },
  {
    name: "counts",
    group: "backend",
  },
  {
    name: "monitor",
    group: "backend",
    monitor: true,
  },
  {
    name: "cosmetics",
    group: "backend",
    monitor: true,
  },
  {
    name: "distributions",
    group: "backend",
    monitor: true,
  },
  {
    name: "heroes",
    group: "backend",
    monitor: true,
  },
  {
    name: "items",
    group: "backend",
    monitor: true,
  },
  {
    name: "leagues",
    group: "backend",
    monitor: true,
  },
  {
    name: "livegames",
    group: "backend",
    monitor: true,
  },
  {
    name: "proplayers",
    group: "backend",
    monitor: true,
  },
  {
    name: "teams",
    group: "backend",
    monitor: true,
  },
  {
    name: "scenarios",
    group: "backend",
  },
  {
    name: "cleanup",
    group: "backend",
    monitor: true,
  },
  {
    name: "syncSubs",
    group: "backend",
    monitor: true,
  },
  {
    name: "reconcile",
    group: "backend",
  },
  {
    name: "rater",
    group: "backend",
  },
];

// If GROUP is set filter to only the matching group
arr = arr.filter(
  (app) => !process.env.GROUP || app.group === process.env.GROUP,
);

export const apps = arr.map((app) => {
  return {
    ...app,
    watch: dev ? true : false,
    ignore_watch: [".git", "node_modules", "build", "json"],
    log_date_format: "YYYY-MM-DDTHH:mm:ss",
    exec_mode: app.exec_mode ?? "fork",
    instances: app.instances ?? 1,
    script: "index.ts",
    interpreter: "node",
    env: {
      ...app.env,
      ROLE: app.role_override ?? app.name,
      APP_NAME: app.name,
    },
  };
});
