import { log, errorType } from "../logger.js";
import amqp, { type ChannelModel } from "amqplib";
import { env } from "../config/env.js";

let connection: ChannelModel | null = null;
let closing = false;

export async function connectRabbitMQ(): Promise<ChannelModel> {
    if (connection) {
        return connection;
    }

    closing = false;
    const activeConnection = await amqp.connect(env.RABBITMQ_URL);

    activeConnection.on("error", (error) => {
        log.error({ errorType: errorType(error) }, "RabbitMQ connection error");
    });

    activeConnection.on("close", () => {
        connection = null;

        if (!closing) {
            log.error("RabbitMQ connection closed unexpectedly");
            process.exitCode = 1;
            process.emit("SIGTERM");
        }
    });

    connection = activeConnection;
    log.info("RabbitMQ connected successfully");

    return activeConnection;
}

export async function closeRabbitMQ(): Promise<void> {
    if (!connection) {
        return;
    }

    closing = true;
    const activeConnection = connection;
    connection = null;

    try {
        await activeConnection.close();
    } finally {
        closing = false;
    }
}
