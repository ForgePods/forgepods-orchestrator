import { createServer } from "node:http";

export function fakeCluster() {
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
