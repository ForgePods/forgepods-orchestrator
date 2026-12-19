import { report } from "../sentry.js";
import { commands } from "../metrics.js";
import { log, errorType } from "../logger.js";
import type { ConfirmChannel, ConsumeMessage } from "amqplib";
import {
    workspaceCommandsSchema,
    type WorkspaceCommands,
} from "../contracts/workspace-commands.js";
import {
    WORKSPACE_COMMAND_DEAD_LETTER_EXCHANGE,
    WORKSPACE_COMMAND_DEAD_LETTER_ROUTING_KEY,
    WORKSPACE_COMMAND_QUEUE,
} from "./topology.js";

const MAX_WORKSPACE_COMMAND_ATTEMPTS = 3;

export type WorkspaceCommandHandler = (
    command: WorkspaceCommands,
) => Promise<void>;

function getPreviousFailureCount(message: ConsumeMessage): number {
    const deaths = message.properties.headers?.["x-death"];

    if (!Array.isArray(deaths)) {
        return 0;
    }

    const mainQueueDeath = deaths.find(
        (death) =>
            death.queue === WORKSPACE_COMMAND_QUEUE &&
            death.reason === "rejected",
    );

    return mainQueueDeath?.count ?? 0;
}

async function moveToDeadLetterQueue(
    channel: ConfirmChannel,
    message: ConsumeMessage,
): Promise<void> {
    channel.publish(
        WORKSPACE_COMMAND_DEAD_LETTER_EXCHANGE,
        WORKSPACE_COMMAND_DEAD_LETTER_ROUTING_KEY,
        message.content,
        {
            ...message.properties,
            persistent: true,
        },
    );

    await channel.waitForConfirms();
    channel.ack(message);
}

async function processMessage(
    channel: ConfirmChannel,
    message: ConsumeMessage,
    handler: WorkspaceCommandHandler,
): Promise<void> {
    let payload: unknown;

    try {
        payload = JSON.parse(message.content.toString("utf8"));
    } catch (error) {
        log.error({ errorType: errorType(error) }, "Workspace command contains invalid JSON");
        await moveToDeadLetterQueue(channel, message);
        return;
    }

    const parsedCommand = workspaceCommandsSchema.safeParse(payload);

    if (!parsedCommand.success) {
        log.error("Workspace command validation failed");
        await moveToDeadLetterQueue(channel, message);
        return;
    }

    const command = { ...parsedCommand.data, jobId: message.properties.messageId };
    const started = Date.now();
    try {
        await handler(parsedCommand.data);
        commands.inc({ command: command.type, outcome: "handled" });
        log.info({ ...command, durationMs: Date.now() - started }, "Command handled");
        channel.ack(message);
    } catch (error) {
        const currentAttempt = getPreviousFailureCount(message) + 1;

        const exhausted = currentAttempt >= MAX_WORKSPACE_COMMAND_ATTEMPTS;
        commands.inc({ command: command.type, outcome: exhausted ? "exhausted" : "retry" });
        const level = exhausted ? "error" : "warn";
        log[level]({ ...command, attempt: currentAttempt, errorType: errorType(error) },
            exhausted ? "Command retries exhausted" : "Command will retry");

        if (exhausted) {
            report(error);
            await moveToDeadLetterQueue(channel, message);
            return;
        }

        channel.nack(message, false, false);
    }
}

export async function consumeWorkspaceCommands(
    channel: ConfirmChannel,
    handler: WorkspaceCommandHandler,
): Promise<() => Promise<void>> {
    await channel.prefetch(1);

    const pending = new Set<Promise<void>>();
    const { consumerTag } = await channel.consume(
        WORKSPACE_COMMAND_QUEUE,
        (message) => {
            if (!message) {
                process.emit("SIGTERM");
                return;
            }

            const delivery = processMessage(channel, message, handler).catch((error) => {
                report(error);
                log.error({ errorType: errorType(error) }, "Command delivery failed");
                process.emit("SIGTERM");
            }).finally(() => pending.delete(delivery));
            pending.add(delivery);
        },
        { noAck: false },
    );

    log.info("Workspace command consumer started successfully");
    return async () => {
        try {
            await channel.cancel(consumerTag);
        } finally {
            await Promise.allSettled(pending);
        }
    };
}
