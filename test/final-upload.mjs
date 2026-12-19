import assert from "node:assert/strict";
import test from "node:test";
import {buildWorkspacePod, buildFlushPod} from "../dist/kubernetes/resources/workspace-pod.js";

test("restore, autosave and offline Stop use the snapshot image and bounded scratch space", () => {
    const pod = buildWorkspacePod({
        forge: {id: "fixture"}, workspace: {id: "ws"}, template: {workspaceImage: "editor:test"},
    }, {
        namespace: "forgepods", s3Bucket: "sample", awsRegion: "us-east-1",
        storageImage: "snapshots:v1", serviceAccountName: "forgepods-workspace", syncIntervalSeconds: 17,
    });
    const flush = buildFlushPod(pod);
    const helpers = [pod.spec.initContainers[0], pod.spec.containers[1], flush.spec.containers[0]];
    assert.deepEqual(helpers.map(c => c.args), [["restore"], ["sync", "--interval", "17"], ["stop"]]);
    for (const helper of helpers) {
        assert.equal(helper.image, "snapshots:v1");
        assert.deepEqual(helper.command, ["python", "/opt/forgepods/snapshot.py"]);
        assert.equal(helper.env.find(e => e.name === "WORKSPACE_S3_URI").value, "s3://sample/code/fixture/");
        assert.equal(helper.resources.limits["ephemeral-storage"], "2Gi");
    }
    assert.equal(flush.spec.volumes.find(v => v.name === "storage-tmp").emptyDir.sizeLimit, "1536Mi");
});
