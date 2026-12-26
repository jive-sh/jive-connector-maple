import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("maple", {
  env: {
    // Seals each connection's API key and managed OTLP source secret. Unset, nothing connects and nothing is opened.
    CONNECTION_KEY: v.optional(v.string()),
    // Maple region: "us" (default) or "eu".
    MAPLE_REGION: v.optional(v.string()),
    // Unset, Maple's regional hosts. Tests name a fake on 127.0.0.1; any other address must be HTTPS.
    MAPLE_API_URL: v.optional(v.string()),
    MAPLE_APP_URL: v.optional(v.string()),
    MAPLE_INGEST_URL: v.optional(v.string()),
  },
});
