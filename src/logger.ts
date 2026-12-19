import { pino } from "pino";

// Only pass safe fields. Raw errors can contain credentials or student data.
export const log = pino({ base: null });
export function errorType(error: unknown) {
    return error instanceof Error ? error.name : "unknown";
}
