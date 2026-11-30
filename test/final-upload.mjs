import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {finalUpload} from "../dist/kubernetes/resources/workspace-pod.js";

test("final upload skips incomplete restores and propagates AWS CLI failures", async t => {
    const folder = await mkdtemp(join(tmpdir(), "forgepods-sync-"));
    t.after(() => rm(folder, {recursive: true, force: true}));
    const log = join(folder, "calls");
    await writeFile(log, "");
    await writeFile(join(folder, "aws"), '#!/bin/sh\necho "$2" >> "$LOG"\n[ "$2" != "$FAIL" ]\n', {mode: 0o755});
    function run(fail = "") {
        return spawnSync("sh", ["-c", finalUpload.replaceAll("/data/", '"$VOLUME"/')], {
            env: {...process.env, VOLUME: folder, WORKSPACE_S3_URI: "s3://test/code/fixture/",
                PATH: folder + ":" + process.env.PATH, LOG: log, FAIL: fail},
        }).status;
    }
    assert.equal(run(), 0);
    assert.equal(await readFile(log, "utf8"), "");
    await writeFile(join(folder, "restored"), "");
    assert.equal(run("cp"), 1);
    assert.equal(await readFile(log, "utf8"), "cp\n");
    assert.equal(run("sync"), 1);
    assert.equal(run(), 0);
    assert.equal(await readFile(log, "utf8"), "cp\ncp\nsync\ncp\nsync\n");
});
