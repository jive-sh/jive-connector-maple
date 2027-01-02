/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as dashboards from "../dashboards.js";
import type * as deviceSignIn from "../deviceSignIn.js";
import type * as logs from "../logs.js";
import type * as maple_answers from "../maple/answers.js";
import type * as maple_call from "../maple/call.js";
import type * as maple_dashboards from "../maple/dashboards.js";
import type * as maple_failure from "../maple/failure.js";
import type * as maple_http_impl from "../maple/http/impl.js";
import type * as maple_http_interface from "../maple/http/interface.js";
import type * as maple_http_retryAfter from "../maple/http/retryAfter.js";
import type * as maple_logs from "../maple/logs.js";
import type * as maple_metrics from "../maple/metrics.js";
import type * as maple_monitors from "../maple/monitors.js";
import type * as maple_otlp from "../maple/otlp.js";
import type * as maple_promql from "../maple/promql.js";
import type * as maple_publicId from "../maple/publicId.js";
import type * as maple_signIn from "../maple/signIn.js";
import type * as maple_system from "../maple/system.js";
import type * as metrics from "../metrics.js";
import type * as monitors from "../monitors.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  connection: typeof connection;
  connector: typeof connector;
  dashboards: typeof dashboards;
  deviceSignIn: typeof deviceSignIn;
  logs: typeof logs;
  "maple/answers": typeof maple_answers;
  "maple/call": typeof maple_call;
  "maple/dashboards": typeof maple_dashboards;
  "maple/failure": typeof maple_failure;
  "maple/http/impl": typeof maple_http_impl;
  "maple/http/interface": typeof maple_http_interface;
  "maple/http/retryAfter": typeof maple_http_retryAfter;
  "maple/logs": typeof maple_logs;
  "maple/metrics": typeof maple_metrics;
  "maple/monitors": typeof maple_monitors;
  "maple/otlp": typeof maple_otlp;
  "maple/promql": typeof maple_promql;
  "maple/publicId": typeof maple_publicId;
  "maple/signIn": typeof maple_signIn;
  "maple/system": typeof maple_system;
  metrics: typeof metrics;
  monitors: typeof monitors;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
