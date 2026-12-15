import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkspacePod, buildFlushPod, finalUpload } from "../dist/kubernetes/resources/workspace-pod.js";

const context = {
    forge: { id: "fixture" },
    workspace: { id: "ws" },
    template: { workspaceImage: "editor:test" },
};
const config = {
    namespace: "forgepods", awsRegion: "us-east-1", s3Bucket: "fixture",
    storageImage: "storage:test", serviceAccountName: "forgepods-workspace",
};
const pod = buildWorkspacePod(context, { ...config, runtimeClassName: "forgepods-sandbox" });
const flush = buildFlushPod(pod);
const [editor, sync] = pod.spec.containers;
const [restore] = pod.spec.initContainers;

test("editor, restore, periodic sync and final upload share isolation and resource limits", () => {
    for (const { spec } of [pod, flush]) {
        assert.equal(spec.runtimeClassName, "forgepods-sandbox");
        assert.equal(spec.serviceAccountName, "forgepods-workspace");
        assert.equal(spec.automountServiceAccountToken, false);
        assert.equal(spec.enableServiceLinks, false);
        assert.equal(spec.securityContext.runAsNonRoot, true);
        assert.equal(spec.securityContext.runAsUser, 1000);
        assert.equal(spec.securityContext.fsGroup, 1000);
        assert.equal(spec.securityContext.seccompProfile.type, "RuntimeDefault");
        for (const volume of spec.volumes) {
            assert.ok(volume.emptyDir?.sizeLimit || volume.persistentVolumeClaim?.claimName === "workspace-fixture");
        }
        for (const c of [...spec.initContainers ?? [], ...spec.containers]) {
            assert.equal(c.securityContext.allowPrivilegeEscalation, false);
            assert.equal(c.securityContext.readOnlyRootFilesystem, true);
            assert.deepEqual(c.securityContext.capabilities.drop, ["ALL"]);
            for (const resource of ["cpu", "memory", "ephemeral-storage"]) {
                assert.ok(c.resources.requests[resource] && c.resources.limits[resource]);
            }
            for (const mount of c.volumeMounts) assert.ok(spec.volumes.some(v => v.name === mount.name));
        }
    }
    assert.equal(buildWorkspacePod(context, config).spec.runtimeClassName, undefined);
});

test("editor has private scratch space and no access to storage credentials or restore marker", () => {
    assert.equal(pod.metadata.annotations["eks.amazonaws.com/skip-containers"], editor.name);
    assert.deepEqual(editor.env.map(v => v.name), ["CS_DISABLE_PROXY"]);
    assert.equal(editor.envFrom, undefined);
    const mounts = Object.fromEntries(editor.volumeMounts.map(v => [v.mountPath, v]));
    assert.deepEqual(Object.keys(mounts).sort(), ["/home/node", "/tmp", "/workspace"]);
    assert.equal(mounts["/workspace"].subPath, "files");
    assert.doesNotMatch(restore.args[0], /chown/);
    for (const helper of [restore, sync, flush.spec.containers[0]]) {
        assert.ok(helper.env.some(v => v.name === "AWS_EC2_METADATA_DISABLED" && v.value === "true"));
        assert.notEqual(helper.volumeMounts.find(m => m.mountPath === "/tmp").name, mounts["/tmp"].name);
        assert.equal(!!helper.volumeMounts.find(m => m.mountPath === "/data").readOnly, helper !== restore);
    }
    assert.equal(flush.metadata.labels["app.kubernetes.io/name"], "forgepods-flush");
    assert.equal(flush.spec.restartPolicy, "Never");
    assert.equal(flush.spec.initContainers, undefined);
    assert.equal(flush.spec.containers.length, 1);
    assert.deepEqual(flush.spec.containers[0].args, [finalUpload]);
    assert.match(finalUpload, /--no-follow-symlinks/);
});

test("production cannot silently fall back to the default runtime", async () => {
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync(process.execPath, ["dist/config/env.js"], {
        encoding: "utf8",
        env: {
            NODE_ENV: "production", DOTENV_CONFIG_PATH: "/dev/null",
            DATABASE_URL: "postgres://localhost/test", RABBITMQ_URL: "amqp://localhost",
            HEALTH_PORT: "8081", AWS_REGION: "us-east-1",
            WORKSPACE_S3_BUCKET: "fixture", WORKSPACE_BASE_DOMAIN: "test.local",
        },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /WORKSPACE_RUNTIME_CLASS/);
});
