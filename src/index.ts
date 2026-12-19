import { report, flushReports } from "./sentry.js";
import { register } from "@prometheus-io/client";
import { log, errorType } from "./logger.js";
import { createServer } from "node:http";
import { env } from "./config/env.js";
import pool, { connectDatabase } from "./database/connectDB.js";
import { startWorkspaceReconciler } from "./reconciliation/workspace-reconciler.js";
import { closeRabbitMQ, connectRabbitMQ } from "./rabbitmq/connectRabbitMQ.js";
import { consumeWorkspaceCommands } from "./rabbitmq/consumer.js";
import { closeRabbitMQChannel, setupRabbitMQTopology } from "./rabbitmq/topology.js";
import { createWorkspaceCommandHandler } from "./workspaces/workspace-command-handler.js";
import { workspaceCommandOperations } from "./workspaces/workspace-operations.js";

let ready = false;
let stopping = false;
let stopConsumer: (() => Promise<void>) | undefined;
let stopReconciler: (() => Promise<void>) | undefined;

const health = createServer(async (request, response) => {
    if (request.url === "/metrics") {
        try {
            response.setHeader("Content-Type", register.contentType);
            response.end(await register.metrics());
        } catch {
            response.writeHead(503).end();
        }
        return;
    }
    if (request.url === "/healthz") response.writeHead(200).end("alive");
    else if (request.url === "/readyz") response.writeHead(ready ? 200 : 503).end(ready ? "ready" : "unavailable");
    else response.writeHead(404).end();
});

async function start() {
    await connectDatabase();
    if (stopping) return;
    const connection = await connectRabbitMQ();
    const channel = await setupRabbitMQTopology(connection);
    if (stopping) return;
    const handle = createWorkspaceCommandHandler(workspaceCommandOperations);
    stopConsumer = await consumeWorkspaceCommands(channel, handle);
    if (stopping) return;
    stopReconciler = startWorkspaceReconciler(handle, {
        namespace: env.KUBERNETES_NAMESPACE,
        intervalMs: env.RECONCILIATION_INTERVAL_SECONDS * 1000,
    }).stop;
    ready = true;
}

async function shutdown() {
    if (stopping) return;
    stopping = true;
    ready = false;
    const deadline = setTimeout(() => process.exit(1), 240_000);
    deadline.unref();
    await startup.catch(() => {});
    const drained = await Promise.allSettled([stopConsumer?.(), stopReconciler?.()]);
    if (drained.some(result => result.status === "rejected")) process.exitCode = 1;
    for (const close of [closeRabbitMQChannel, closeRabbitMQ, () => pool.end()]) {
        try {
            await close();
        } catch (error) {
            report(error);
            log.error({ errorType: errorType(error) }, "Worker shutdown failed");
            process.exitCode = 1;
        }
    }
    await flushReports();
    health.close();
    clearTimeout(deadline);
}

health.listen(env.HEALTH_PORT);
const startup = start();
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
startup.catch(error => {
    report(error);
    log.error({ errorType: errorType(error) }, "Worker startup failed");
    process.exitCode = 1;
    void shutdown();
});
