import { defineApp } from "convex/server";
import { v } from "convex/values";
import maple from "jive-connector-maple/convex.config.js";

const app = defineApp({
  env: {
    CONNECTION_KEY: v.optional(v.string()),
    MAPLE_REGION: v.optional(v.string()),
    MAPLE_API_URL: v.optional(v.string()),
    MAPLE_APP_URL: v.optional(v.string()),
    MAPLE_INGEST_URL: v.optional(v.string()),
  },
});

app.use(maple, {
  env: {
    CONNECTION_KEY: app.env.CONNECTION_KEY,
    MAPLE_REGION: app.env.MAPLE_REGION,
    MAPLE_API_URL: app.env.MAPLE_API_URL,
    MAPLE_APP_URL: app.env.MAPLE_APP_URL,
    MAPLE_INGEST_URL: app.env.MAPLE_INGEST_URL,
  },
});

export default app;
