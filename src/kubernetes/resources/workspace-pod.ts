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
    runtimeClassName?: string;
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

const containerSecurity = {
    allowPrivilegeEscalation: false,
    capabilities: { drop: ["ALL"] },
    readOnlyRootFilesystem: true,
};

const storageResources = {
    requests: { cpu: "50m", memory: "128Mi", "ephemeral-storage": "64Mi" },
    limits: { cpu: "500m", memory: "512Mi", "ephemeral-storage": "256Mi" },
};

export function buildWorkspacePod(
    context: WorkspaceContext,
    config: WorkspacePodConfig,
): V1Pod {
    const resourceName = getWorkspaceResourceName(context.forge.id);
    const workspaceS3Uri = `s3://${config.s3Bucket}/code/${context.forge.id}/`;
    const syncIntervalSeconds = config.syncIntervalSeconds ?? 10;
    const labels = getWorkspaceLabels(context);
    const storageEnvironment = [
        { name: "HOME", value: "/tmp" },
        { name: "AWS_EC2_METADATA_DISABLED", value: "true" },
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
            enableServiceLinks: false,
            ...(config.runtimeClassName ? { runtimeClassName: config.runtimeClassName } : {}),
            // Let Kubernetes make the PVC writable without running restore as root.
            securityContext: {
                runAsNonRoot: true,
                runAsUser: 1000,
                runAsGroup: 1000,
                fsGroup: 1000,
                fsGroupChangePolicy: "OnRootMismatch",
                seccompProfile: { type: "RuntimeDefault" },
            },
            restartPolicy: "Always",
            terminationGracePeriodSeconds: 30,
            volumes: [
                { name: "editor-home", emptyDir: { sizeLimit: "512Mi" } },
                { name: "editor-tmp", emptyDir: { sizeLimit: "256Mi" } },
                { name: "storage-tmp", emptyDir: { sizeLimit: "128Mi" } },
                {
                    name: "workspace",
                    persistentVolumeClaim: { claimName: resourceName },
                },
            ],
            initContainers: [
                {
                    name: "restore-workspace",
                    image: config.storageImage,
                    securityContext: containerSecurity,
                    resources: storageResources,
                    workingDir: "/tmp",
                    imagePullPolicy: "IfNotPresent",
                    command: ["/bin/sh", "-c"],
                    args: [
                        [
                            "set -eu",
                            "if [ ! -f /data/restored ]; then",
                            "  mkdir -p /data/files",
                            '  aws s3 sync "$WORKSPACE_S3_URI" /data/files --delete',
                            "  touch /data/restored",
                            "fi",
                        ].join("\n"),
                    ],
                    env: storageEnvironment,
                    volumeMounts: [
                        { name: "storage-tmp", mountPath: "/tmp" },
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
                    securityContext: containerSecurity,
                    resources: {
                        requests: { cpu: "100m", memory: "256Mi", "ephemeral-storage": "128Mi" },
                        limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "1Gi" },
                    },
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
                        { name: "editor-home", mountPath: "/home/node" },
                        { name: "editor-tmp", mountPath: "/tmp" },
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
                    securityContext: containerSecurity,
                    resources: storageResources,
                    workingDir: "/tmp",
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
                        { name: "storage-tmp", mountPath: "/tmp" },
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

// Derive the final upload from the desired Pod, never from the live, mutated Pod.
export function buildFlushPod(pod: V1Pod): V1Pod {
    const { initContainers: _restore, containers, volumes, ...shared } = pod.spec!;
    const sync = containers.find(container => container.name === "sync-workspace")!;
    return {
        apiVersion: "v1",
        kind: "Pod",
        metadata: {
            name: pod.metadata!.name + "-flush",
            namespace: pod.metadata!.namespace!,
            labels: { ...pod.metadata!.labels, "app.kubernetes.io/name": "forgepods-flush" },
        },
        spec: {
            ...shared,
            restartPolicy: "Never",
            volumes: volumes!.filter(volume => sync.volumeMounts!.some(mount => mount.name === volume.name)),
            containers: [{ ...sync, args: [finalUpload] }],
        },
    };
}
