import { report } from "../sentry.js";
import { log, errorType } from "../logger.js";
import type { WorkspaceCommands } from "../contracts/workspace-commands.js";
import {
    getWorkspaceContext,
    listWorkspaceIdsForReconciliation,
    type WorkspaceContext,
} from "../database/workspace-repository.js";
import { workspaceResourcesConfig } from "../workspaces/workspace-operations.js";
import { workspaceResources } from "../kubernetes/workspace-resources.js";

const DEFAULT_BATCH_SIZE = 100;

type WorkspaceCommandHandler = (
    command: WorkspaceCommands,
) => Promise<void>;

export type WorkspaceReconcilerOptions = {
    namespace: string;
    intervalMs: number;
    batchSize?: number;
};

export type WorkspaceReconciler = {
    stop: () => Promise<void>;
};

function createCommand(
    context: WorkspaceContext,
    type: WorkspaceCommands["type"],
): WorkspaceCommands {
    return {
        type,
        workspaceId: context.workspace.id,
    };
}

async function getReconciliationCommand(
    context: WorkspaceContext,
    namespace: string,
): Promise<WorkspaceCommands | null> {
    const resources = workspaceResources(context, { ...workspaceResourcesConfig, namespace });
    if (context.forge.status === "deleting" || context.workspace.desiredState === "stopped") {
        if (context.workspace.status === "stopped" && !(await resources.state()).exists) return null;
        return createCommand(context, context.forge.status === "deleting" ? "DELETE_WORKSPACE" : "STOP_WORKSPACE");
    }
    if (context.workspace.status === "ready" && (await resources.state()).ready) return null;
    return createCommand(context, "START_WORKSPACE");
}

async function reconcileWorkspace(
    workspaceId: string,
    namespace: string,
    handleCommand: WorkspaceCommandHandler,
): Promise<void> {
    const context = await getWorkspaceContext(workspaceId);

    if (!context) {
        return;
    }

    const command = await getReconciliationCommand(context, namespace);

    if (!command) {
        return;
    }

    log.info(command, "Reconciling workspace");
    await handleCommand(command);
}

async function runReconciliationPass(
    namespace: string,
    batchSize: number,
    handleCommand: WorkspaceCommandHandler,
    stopping: () => boolean,
): Promise<void> {
    let afterWorkspaceId: string | null = null;

    while (true) {
        const workspaceIds = await listWorkspaceIdsForReconciliation(
            afterWorkspaceId,
            batchSize,
        );

        for (const workspaceId of workspaceIds) {
            if (stopping()) return;
            try {
                await reconcileWorkspace(
                    workspaceId,
                    namespace,
                    handleCommand,
                );
            } catch (error) {
                report(error);
                log.error({ workspaceId, errorType: errorType(error) }, "Workspace reconciliation failed");
            }
        }

        if (workspaceIds.length < batchSize) {
            return;
        }

        afterWorkspaceId = workspaceIds[workspaceIds.length - 1] ?? null;
    }
}

export function startWorkspaceReconciler(
    handleCommand: WorkspaceCommandHandler,
    options: WorkspaceReconcilerOptions,
): WorkspaceReconciler {
    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

    if (options.intervalMs <= 0 || batchSize <= 0) {
        throw new Error("Reconciliation timings and batch size must be positive");
    }

    let stopped = false;
    let timer: NodeJS.Timeout | undefined;

    let active: Promise<void>;
    const run = async () => {
        try {
            await runReconciliationPass(
                options.namespace,
                batchSize,
                handleCommand,
                () => stopped,
            );
        } catch (error) {
            report(error);
            log.error({ errorType: errorType(error) }, "Workspace reconciliation pass failed");
        } finally {
            if (!stopped) {
                timer = setTimeout(() => { active = run(); }, options.intervalMs);
            }
        }
    };

    log.info("Workspace reconciler started successfully");
    active = run();

    return {
        stop: async () => {
            stopped = true;

            if (timer) {
                clearTimeout(timer);
            }
            await active;
        },
    };
}
