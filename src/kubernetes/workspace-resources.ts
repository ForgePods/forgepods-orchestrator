import type { V1PersistentVolumeClaim, V1Pod, V1Service, V1Ingress } from "@kubernetes/client-node";
import type { WorkspaceContext } from "../database/workspace-repository.js";
import { isKubernetesApiError } from "./api-error.js";
import { coreV1Api as core, networkingV1Api as network } from "./client.js";
import { isWorkspacePodReady } from "./workspace-readiness.js";
import { buildWorkspaceIngress, type WorkspaceIngressConfig } from "./resources/workspace-ingress.js";
import { buildWorkspacePod, getWorkspaceResourceName, finalUpload, type WorkspacePodConfig } from "./resources/workspace-pod.js";
import { buildWorkspaceService } from "./resources/workspace-service.js";

export type WorkspaceResourcesConfig = WorkspacePodConfig & WorkspaceIngressConfig;

async function ifPresent<T>(operation: () => Promise<T>) {
    try {
        return await operation();
    } catch (error) {
        if (isKubernetesApiError(error, 404)) return null;
        throw error;
    }
}

// Kubernetes adds defaults and admission-injected fields. Compare only fields we own.
function matches(actual: unknown, desired: unknown): boolean {
    if (Array.isArray(desired)) {
        if (!Array.isArray(actual)) return false;
        if (!desired.some(entry => entry?.name) && desired.length !== actual.length) return false;
        return desired.every((entry, index) => {
            const live = entry?.name ? actual.find(item => item.name === entry.name) : actual[index];
            return matches(live, entry);
        });
    }
    if (desired && typeof desired === "object") {
        if (!actual || typeof actual !== "object") return false;
        return Object.entries(desired).every(([key, value]) => matches(Reflect.get(actual, key), value));
    }
    return actual === desired;
}

function serviceMatches(live: V1Service, desired: V1Service) {
    return matches(live.spec, desired.spec)
        && Object.keys(live.spec?.selector ?? {}).length === Object.keys(desired.spec?.selector ?? {}).length
        && live.spec?.ports?.length === desired.spec?.ports?.length;
}

function ingressMatches(live: V1Ingress, desired: V1Ingress) {
    return matches(live.spec, desired.spec)
        && live.spec?.rules?.length === desired.spec?.rules?.length
        && (live.spec?.tls?.length ?? 0) === (desired.spec?.tls?.length ?? 0)
        && live.spec?.rules?.every((rule, index) =>
            rule.http?.paths.length === desired.spec?.rules?.[index]?.http?.paths.length);
}

async function until<T>(read: () => Promise<T>, done: (state: T) => boolean, description: string) {
    const deadline = Date.now() + 180_000;
    do {
        if (done(await read())) return;
        await new Promise(resolve => setTimeout(resolve, 1000));
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
}

export function workspaceResources(context: WorkspaceContext, config: WorkspaceResourcesConfig) {
    const name = getWorkspaceResourceName(context.forge.id);
    const location = { namespace: config.namespace, name };
    const flushLocation = { ...location, name: name + "-flush" };
    const pod = buildWorkspacePod(context, config);
    const service = buildWorkspaceService(context, config.namespace);
    const ingress = buildWorkspaceIngress(context, config);
    const claim: V1PersistentVolumeClaim = {
        metadata: pod.metadata!,
        spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "1Gi" } } },
    };

    const readPod = () => ifPresent(() => core.readNamespacedPod(location));
    const readFlush = () => ifPresent(() => core.readNamespacedPod(flushLocation));
    const readClaim = () => ifPresent(() => core.readNamespacedPersistentVolumeClaim(location));
    const readService = () => ifPresent(() => core.readNamespacedService(location));
    const readIngress = () => ifPresent(() => network.readNamespacedIngress(location));

    async function removePod(target: typeof location) {
        await ifPresent(() => core.deleteNamespacedPod(target));
        await until(() => ifPresent(() => core.readNamespacedPod(target)), value => !value, target.name + " removal");
    }

    async function state() {
        const [live, route, endpoint, volume, flush] = await Promise.all([
            readPod(), readIngress(), readService(), readClaim(), readFlush(),
        ]);
        return {
            exists: Boolean(live || route || endpoint || volume || flush),
            ready: Boolean(live && !live.metadata?.deletionTimestamp && isWorkspacePodReady(live)
                && matches(live.metadata?.labels, pod.metadata?.labels)
                && matches(live.spec, pod.spec) && endpoint && serviceMatches(endpoint, service)
                && route && ingressMatches(route, ingress) && volume && !flush),
        };
    }

    function checkVolume(live: V1Pod | null) {
        if (live && !live.spec?.volumes?.some(v => v.name === "workspace" && v.persistentVolumeClaim?.claimName === name)) {
            throw new Error("Workspace uses legacy temporary storage. Back up its files before replacing the Pod.");
        }
    }

    async function ensure() {
        const live = await readPod();
        checkVolume(live);
        if (await readFlush()) await removePod(flushLocation);
        const volume = await readClaim();
        if (volume?.metadata?.deletionTimestamp) throw new Error("Workspace volume is terminating");
        if (!volume) await core.createNamespacedPersistentVolumeClaim({ ...location, body: claim });
        const replace = live && (live.metadata?.deletionTimestamp || live.status?.phase === "Failed"
            || live.status?.phase === "Succeeded" || !matches(live.spec, pod.spec)
            || !matches(live.metadata?.labels, pod.metadata?.labels));
        if (replace) await removePod(location);
        if (!live || replace) await core.createNamespacedPod({ ...location, body: pod });

        const endpoint = await readService();
        if (!endpoint) await core.createNamespacedService({ ...location, body: service });
        else if (!serviceMatches(endpoint, service)) {
            await core.replaceNamespacedService({ ...location, body: {
                ...endpoint, spec: { ...endpoint.spec, ...service.spec },
            } });
        }
        const route = await readIngress();
        if (!route) await network.createNamespacedIngress({ ...location, body: ingress });
        else if (!ingressMatches(route, ingress)) {
            await network.replaceNamespacedIngress({ ...location, body: { ...ingress, metadata: route.metadata! } });
        }
    }

    async function flushVolume() {
        let flush = await readFlush();
        if (flush?.status?.phase === "Failed" || flush?.metadata?.deletionTimestamp) {
            await removePod(flushLocation);
            flush = null;
        }
        if (!flush) {
            const sync = pod.spec!.containers.find(container => container.name === "sync-workspace")!;
            await core.createNamespacedPod({ ...flushLocation, body: {
                metadata: { ...pod.metadata, name: flushLocation.name,
                    labels: { ...pod.metadata?.labels, "app.kubernetes.io/name": "forgepods-flush" } },
                spec: {
                    serviceAccountName: config.serviceAccountName,
                    automountServiceAccountToken: false,
                    restartPolicy: "Never",
                    volumes: pod.spec!.volumes!,
                    containers: [{ ...sync, args: [finalUpload] }],
                },
            } });
        }
        await until(readFlush, result => {
            if (!result || result.status?.phase === "Failed") throw new Error("Final S3 sync failed; workspace volume retained");
            return result.status?.phase === "Succeeded";
        }, "final S3 sync");
    }

    async function remove() {
        checkVolume(await readPod());
        await ifPresent(() => network.deleteNamespacedIngress(location));
        await ifPresent(() => core.deleteNamespacedService(location));
        await removePod(location);
        const volume = await readClaim();
        if (volume && !volume.metadata?.deletionTimestamp) await flushVolume();
        await removePod(flushLocation);
        if (volume) await ifPresent(() => core.deleteNamespacedPersistentVolumeClaim(location));
        await until(state, snapshot => !snapshot.exists, "workspace resource removal");
    }

    return { state, ensure, remove };
}
