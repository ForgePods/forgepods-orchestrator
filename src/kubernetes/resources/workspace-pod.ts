import type { V1Pod } from "@kubernetes/client-node";
import type { WorkspaceContext } from "../../database/workspace-repository.js";

const uploadOptions = '--no-follow-symlinks --exclude "node_modules/*" --exclude "dist/*" --exclude "build/*" --exclude ".git/*"';
export const uploadFiles = `aws s3 sync /data/files "$WORKSPACE_S3_URI" --delete ${uploadOptions}`;
// A same-size edit can fall inside S3's timestamp resolution. Force the final file
// copies, then propagate deletions while the editor is offline.
export const finalUpload = [
    "set -eu",
    "if [ -f /data/restored ]; then",
    `  aws s3 cp /data/files "$WORKSPACE_S3_URI" --recursive ${uploadOptions}`,
    `  ${uploadFiles}`,
    "fi",
].join("\n");


export const WORKSPACE_IDE_PORT = 8080;

export type WorkspacePodConfig = {
    namespace: string;
    s3Bucket: string;
    awsRegion: string;
    storageImage: string;
    serviceAccountName: string;
    syncIntervalSeconds?: number;
};

export function getWorkspaceResourceName(forgeId: string): string {
    return `workspace-${forgeId}`;
}

export function getWorkspaceLabels(context: WorkspaceContext) {
    return {
        "app.kubernetes.io/name": "forgepods-workspace",
        "app.kubernetes.io/managed-by": "forgepods-orchestrator",
        "forgepods.dev/workspace-id": context.workspace.id,
        "forgepods.dev/forge-id": context.forge.id,
    };
}

export function buildWorkspacePod(
    context: WorkspaceContext,
    config: WorkspacePodConfig,
): V1Pod {
    const resourceName = getWorkspaceResourceName(context.forge.id);
    const workspaceS3Uri = `s3://${config.s3Bucket}/code/${context.forge.id}/`;
    const syncIntervalSeconds = config.syncIntervalSeconds ?? 10;
    const labels = getWorkspaceLabels(context);
    const storageEnvironment = [
        {
            name: "AWS_REGION",
            value: config.awsRegion,
        },
        {
            name: "WORKSPACE_S3_URI",
            value: workspaceS3Uri,
        },
    ];

    return {
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
            name: resourceName,
            namespace: config.namespace,
            labels,
            annotations: { "eks.amazonaws.com/skip-containers": "code-server" },
        },
        spec: {
            serviceAccountName: config.serviceAccountName,
            automountServiceAccountToken: false,
            restartPolicy: "Always",
            terminationGracePeriodSeconds: 30,
            volumes: [
                {
                    name: "workspace",
                    persistentVolumeClaim: { claimName: resourceName },
                },
            ],
            initContainers: [
                {
                    name: "restore-workspace",
                    image: config.storageImage,
                    imagePullPolicy: "IfNotPresent",
                    command: ["/bin/sh", "-c"],
                    args: [
                        [
                            "set -eu",
                            "if [ ! -f /data/restored ]; then",
                            "  mkdir -p /data/files",
                            '  aws s3 sync "$WORKSPACE_S3_URI" /data/files --delete',
                            "  chown -R 1000:1000 /data/files",
                            "  touch /data/restored",
                            "fi",
                        ].join("\n"),
                    ],
                    env: storageEnvironment,
                    volumeMounts: [
                        {
                            name: "workspace",
                            mountPath: "/data",
                        },
                    ],
                },
            ],
            containers: [
                {
                    name: "code-server",
                    image: context.template.workspaceImage,
                    env: [{ name: "CS_DISABLE_PROXY", value: "1" }],
                    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                    resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { cpu: "1", memory: "1Gi" } },
                    imagePullPolicy: "IfNotPresent",
                    ports: [
                        {
                            name: "ide",
                            containerPort: WORKSPACE_IDE_PORT,
                            protocol: "TCP",
                        },
                    ],
                    readinessProbe: {
                        tcpSocket: {
                            port: WORKSPACE_IDE_PORT,
                        },
                        initialDelaySeconds: 2,
                        periodSeconds: 2,
                        timeoutSeconds: 1,
                        failureThreshold: 30,
                    },
                    volumeMounts: [
                        {
                            name: "workspace",
                            mountPath: "/workspace",
                            subPath: "files",
                        },
                    ],
                },
                {
                    name: "sync-workspace",
                    image: config.storageImage,
                    imagePullPolicy: "IfNotPresent",
                    command: ["/bin/sh", "-c"],
                    args: [
                        [
                            "set -eu",
                            "while true; do",
                            `  sleep ${syncIntervalSeconds}`,
                            `  ${uploadFiles}`,
                            "done",
                        ].join("\n"),
                    ],
                    env: storageEnvironment,
                    volumeMounts: [
                        {
                            name: "workspace",
                            mountPath: "/data",
                            readOnly: true,
                        },
                    ],
                },
            ],
        },
    };
}
