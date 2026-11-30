import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as tcpServer, connect } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import amqp from "amqplib";

const database = "postgres://postgres:test@127.0.0.1:25432/postgres";
const broker = "amqp://worker:test@127.0.0.1:25672";
const health = "http://127.0.0.1:25433";
const queue = "orchestrator.workspace.commands";

async function eventually(check, label, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await check()) {
            console.log("Verified", label);
            return;
        }
        await sleep(100);
    }
    assert.fail("Timed out: " + label);
}

function fakeCluster() {
    const objects = new Map();
    const creations = [];
    const settings = { ready: true, flush: "Succeeded", unavailable: false };
    const server = createServer(async (request, response) => {
        const url = new URL(request.url, "http://localhost");
        const [, kind, name] = url.pathname.match(/\/namespaces\/forgepods\/(\w+)(?:\/([^/]+))?$/) ?? [];
        let body = "";
        for await (const chunk of request) body += chunk;
        const data = body ? JSON.parse(body) : undefined;
        const key = kind + "/" + (name ?? data?.metadata?.name);
        function reply(code, result) {
            response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(result));
        }
        if (settings.unavailable) return reply(503, { message: "simulated outage" });
        if (request.method === "POST" || request.method === "PUT") {
            if (request.method === "POST" && objects.has(key)) return reply(409, {});
            if (request.method === "POST") creations.push(key);
            if (kind === "pods") {
                data.status = key.endsWith("-flush") ? { phase: settings.flush } : {
                    phase: "Running", conditions: [{type: "Ready", status: settings.ready ? "True" : "False"}],
                };
            }
            objects.set(key, data);
            return reply(201, data);
        }
        if (!objects.has(key)) return reply(404, { code: 404 });
        if (request.method === "DELETE") {
            objects.delete(key);
            return reply(200, { status: "Success" });
        }
        reply(200, objects.get(key));
    });
    return { objects, creations, settings, server };
}

test("worker lifecycle with PostgreSQL, RabbitMQ and simulated Kubernetes", {timeout: 120000}, async t => {
    const cleanup = [];
    t.after(async () => {
        for (const close of cleanup.reverse()) await close();
    });
    const cluster = fakeCluster();
    const pool = new pg.Pool({connectionString: database});
    cleanup.push(() => pool.end());
    const connection = await amqp.connect(broker);
    cleanup.push(() => connection.close());
    const channel = await connection.createConfirmChannel();
    const folder = await mkdtemp(join(tmpdir(), "forgepods-worker-"));
    cleanup.push(() => rm(folder, {recursive: true, force: true}));
    cluster.server.listen(0, "127.0.0.1");
    await once(cluster.server, "listening");
    cleanup.push(() => cluster.server.close());
    const kubeconfig = join(folder, "kubeconfig");
    await writeFile(kubeconfig, JSON.stringify({
        apiVersion: "v1", kind: "Config", "current-context": "test",
        clusters: [{name: "test", cluster: {"insecure-skip-tls-verify": true, server: "http://127.0.0.1:" + cluster.server.address().port}}],
        contexts: [{name: "test", context: {cluster: "test", user: "test"}}], users: [{name: "test", user: {}}],
    }));
    const [owner, template, forge, workspace] = Array.from({length: 4}, () => crypto.randomUUID());
    await pool.query('INSERT INTO "User" (id,username,email,password_hash,updated_at) VALUES ($1,$2,$2,$2,now())', [owner, owner]);
    cleanup.push(async () => {
        await pool.query('DELETE FROM "User" WHERE id=$1', [owner]);
        await pool.query('DELETE FROM "Template" WHERE id=$1', [template]);
    });
    await pool.query(`INSERT INTO "Template" (id,slug,name,language,s3_prefix,workspace_image,updated_at)
        VALUES ($1,$2,'JS','js','starter','test-image',now())`, [template, template]);
    await pool.query(`INSERT INTO "Forge" (id,owner_id,template_id,name,slug,status,updated_at)
        VALUES ($1,$2,$3,'JS','test','active',now())`, [forge, owner, template]);
    await pool.query('INSERT INTO "Workspace" (id,forge_id,updated_at) VALUES ($1,$2,now())', [workspace, forge]);

    let brokerSocket;
    const proxy = tcpServer(client => {
        const upstream = connect(25672, "127.0.0.1");
        brokerSocket = client;
        client.pipe(upstream).pipe(client);
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    cleanup.push(() => proxy.close());
    let worker;
    let output = "";
    async function boot() {
        worker = spawn(process.execPath, ["dist/index.js"], {env: {...process.env,
            DATABASE_URL: database, RABBITMQ_URL: "amqp://worker:test@127.0.0.1:" + proxy.address().port, HEALTH_PORT: "25433",
            KUBECONFIG: kubeconfig, KUBERNETES_NAMESPACE: "forgepods", WORKSPACE_S3_BUCKET: "test",
            AWS_REGION: "us-east-1", WORKSPACE_BASE_DOMAIN: "test.local", RECONCILIATION_INTERVAL_SECONDS: "1",
        }, stdio: ["ignore", "pipe", "pipe"]});
        for (const stream of [worker.stdout, worker.stderr]) stream.on("data", data => {output += data;});
        await eventually(async () => {
            if (worker.exitCode !== null) throw new Error(output);
            return fetch(health + "/readyz").then(r => r.ok).catch(() => false);
        }, "worker startup");
    }
    cleanup.push(async () => {
        if (worker && worker.exitCode === null && worker.signalCode === null) {
            const exit = once(worker, "exit");
            worker.kill("SIGKILL");
            await exit;
        }
        if (process.env.DEBUG_WORKER_TEST) console.log(output.slice(-5000));
    });
    const name = "workspace-" + forge;
    const pod = "pods/" + name;
    const desired = value => pool.query('UPDATE "Workspace" SET desired_state=$1 WHERE id=$2', [value, workspace]);
    const status = async () => (await pool.query('SELECT status FROM "Workspace" WHERE id=$1', [workspace])).rows[0].status;
    const command = async type => {
        channel.sendToQueue(queue, Buffer.from(JSON.stringify({type, workspaceId: workspace})));
        await channel.waitForConfirms();
    };
    await boot();
    await desired("running");
    await command("START_WORKSPACE");
    await eventually(async () => await status() === "ready", "start");
    await command("START_WORKSPACE");
    await command("DELETE_WORKSPACE"); // stale delete for an active Forge
    const originalCount = cluster.creations.length;
    const service = cluster.objects.get("services/" + name);
    service.spec.ports[0].port = 9000;
    cluster.objects.get("ingresses/" + name).spec.rules[0].host = "wrong.local";
    await eventually(() => cluster.objects.get("services/" + name).spec.ports[0].port === 8080
        && cluster.objects.get("ingresses/" + name).spec.rules[0].host !== "wrong.local", "drift repair");
    assert.equal(cluster.creations.length, originalCount);

    const broken = cluster.objects.get(pod);
    broken.status = { phase: "Failed" };
    await eventually(() => cluster.objects.get(pod)?.status.phase === "Running", "failed Pod replacement");
    assert.equal(cluster.creations.filter(key => key === "persistentvolumeclaims/" + name).length, 1);

    cluster.settings.flush = "Failed";
    await desired("stopped");
    await command("STOP_WORKSPACE");
    await eventually(async () => await status() === "error", "failed upload");
    assert.ok(cluster.objects.has("persistentvolumeclaims/" + name));
    assert.ok(!cluster.objects.has(pod));
    cluster.settings.flush = "Succeeded";
    await eventually(async () => await status() === "stopped" && cluster.objects.size === 0, "sync retry");

    cluster.settings.ready = false;
    await desired("running");
    await command("START_WORKSPACE");
    await eventually(() => cluster.objects.has(pod), "start in progress");
    await desired("stopped");
    const exit = once(worker, "exit");
    worker.kill("SIGTERM");
    await eventually(async () => (await fetch(health + "/readyz")).status === 503, "draining readiness");
    cluster.objects.get(pod).status.conditions[0].status = "True";
    assert.equal((await exit)[0], 0);
    assert.equal(await status(), "stopped");
    assert.equal(cluster.objects.size, 0);

    cluster.settings.ready = true;
    await desired("running");
    await boot();
    await eventually(async () => await status() === "ready", "restart recovered lost Start");
    const count = cluster.creations.filter(key => key === pod).length;
    await pool.query('UPDATE "Forge" SET status=\'deleting\' WHERE id=$1', [forge]);
    await eventually(async () => await status() === "stopped" && cluster.objects.size === 0, "lost Delete");
    await command("START_WORKSPACE");
    await sleep(200);
    assert.equal(cluster.creations.filter(key => key === pod).length, count);

    const lostConnection = once(worker, "exit");
    brokerSocket.destroy();
    assert.equal((await lostConnection)[0], 1);
    await boot(); // Same entry point a Deployment starts after a broker disconnect.

    // Force the same delivery to fail three times through the real retry exchange.
    cluster.settings.unavailable = true;
    await command("DELETE_WORKSPACE");
    let dead;
    await eventually(async () => {
        dead = await channel.get(queue + ".dead-letter", {noAck: true});
        return dead && JSON.parse(dead.content).workspaceId === workspace
            && JSON.parse(dead.content).type === "DELETE_WORKSPACE";
    }, "retry exhausted");
    assert.ok(dead.properties.headers["x-death"].some(entry => entry.queue === queue && entry.count >= 2));
});
