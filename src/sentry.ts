import "dotenv/config";

const sentry = process.env.SENTRY_DSN ? await import("@sentry/node") : null;

if (sentry) {
    sentry.init({
        dsn: process.env.SENTRY_DSN!,
        defaultIntegrations: false,
        integrations: [sentry.onUncaughtExceptionIntegration(), sentry.onUnhandledRejectionIntegration()],
        // Only send code locations. Error messages can contain credentials or student data.
        beforeSend(event) {
            const error = event.exception?.values?.[0];
            if (!error) return null;
            const frames = error.stacktrace?.frames?.map(frame => ({
                filename: frame.filename?.match(/[\w.-]+\.[cm]?[jt]s$/)?.[0] ?? "unknown",
                lineno: frame.lineno ?? 0,
                colno: frame.colno ?? 0,
            })) ?? [];
            const name = error.type ?? "Error";
            const type = ["TypeError", "ReferenceError", "RangeError"].includes(name) ? name : "Error";
            return {
                type: event.type,
                event_id: event.event_id!,
                environment: process.env.NODE_ENV ?? "development",
                tags: { service: "orchestrator" },
                exception: { values: [{ type, value: "Server operation failed", stacktrace: { frames } }] },
            };
        },
    });
}

export function report(error: unknown) {
    sentry?.captureException(error);
}

export async function flushReports() {
    await sentry?.flush(1500);
}
