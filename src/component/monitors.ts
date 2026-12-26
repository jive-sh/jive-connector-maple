import { connector } from "./connector";

export const { create, get, list, update, remove, status, mute, unmute } = connector.resourceType("monitor");
