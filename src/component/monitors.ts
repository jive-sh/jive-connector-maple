import { connector } from "./connector";

export const { create, get, list, update, remove, resolve, status, mute, unmute } = connector.resourceType("monitor");
