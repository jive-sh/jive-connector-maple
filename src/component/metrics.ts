import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, ingest, ingestBatch, query } = connector.resourceType("metric");
