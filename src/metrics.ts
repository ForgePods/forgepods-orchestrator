import { Counter, Histogram, Gauge } from "@prometheus-io/client";
import pool from "./database/connectDB.js";

export const commands = new Counter({
    name: "forgepods_commands_total",
    help: "RabbitMQ delivery attempts by command and outcome",
    labelNames: ["command", "outcome"],
});

// Prometheus needs a zero sample before it can detect the first failure.
for (const command of ["START_WORKSPACE", "STOP_WORKSPACE", "DELETE_WORKSPACE"]) {
    commands.inc({ command, outcome: "exhausted" }, 0);
}

export const startup = new Histogram({
    name: "forgepods_workspace_start_duration_seconds",
    help: "Worker time from starting a workspace until ready, excluding queue time",
    buckets: [2, 5, 10, 20, 30, 60, 120, 240],
});

// Every worker sees the same database. Use max across replicas in Grafana.
new Gauge({
    name: "forgepods_active_workspaces",
    help: "Workspaces recorded as ready",
    async collect() {
        const result = await pool.query(`SELECT count(*) FROM "Workspace" WHERE status = 'ready'`);
        this.set(Number(result.rows[0].count));
    },
});
