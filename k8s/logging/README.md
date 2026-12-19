# ForgePods logs

Pino writes one JSON line per event. Alloy reads node files, Loki keeps seven days of logs, and Grafana searches Loki.

## Install once per cluster

Use a Linux cluster with a default StorageClass, enforced NetworkPolicy and permission to mount node log files. Check your kubectl context first. Run from this directory.

```sh
kubectl config current-context
kubectl create namespace forgepods-logging
openssl rand -hex 24 | tr -d '\n' | kubectl -n forgepods-logging create secret generic grafana-admin --from-file=GF_SECURITY_ADMIN_PASSWORD=/dev/stdin
kubectl apply -k base
```

For a fresh AWS installation, replace the last command with the following. First provide a service account named loki in forgepods-logging with workload identity for a dedicated private bucket. Allow bucket listing and object read, write and delete for retention. Keep student storage separate.

```sh
kubectl -n forgepods-logging create configmap logging-s3 --from-literal=region="$AWS_REGION" --from-literal=bucket="$LOKI_BUCKET"
kubectl apply -k s3
```

Choose storage before ingesting logs. Switching later requires a Loki schema migration. The base stores data on a 10 GiB volume. S3 still uses the volume for local working files. Monitor free space. One Loki instance keeps costs down but has downtime during restarts.

## Connect the servers

Rebuild and roll out the updated API, jobs and orchestrator images. In namespace forgepods, match these pod prefixes and container names or edit [config.alloy](base/config.alloy) and reapply the same installation directory.

| Pod prefix | Container |
|---|---|
| forgepods-api- | api |
| forgepods-jobs- | jobs |
| forgepods-mail- | mail |
| forgepods-orchestrator- | worker |

Reserve those names for trusted workloads. Alloy mounts node logs read-only and tails only the paths listed above. It skips plain text. Keep credentials, request bodies, raw errors and student content out of JSON logs.

## Read logs

```sh
kubectl -n forgepods-logging get pods
kubectl -n forgepods-logging get secret grafana-admin -o jsonpath='{.data.GF_SECURITY_ADMIN_PASSWORD}' | base64 -d
echo
kubectl -n forgepods-logging port-forward deployment/grafana 3000:3000
```

Open http://localhost:3000 with user admin and the printed password. Use Explore → ForgePods → Code. Grafana's local settings reset on pod replacement. Loki stores the logs separately.

Start a workspace and try these queries.

```logql
{app="forgepods-api"} | json | status=202
{app=~"forgepods-.+"} | json | level >= 50
{app=~"forgepods-.+"} | json | workspaceId="replace-with-workspace-id"
```

Use forgeId to find the job runner's “Command published” record. Its jobId connects to the worker delivery and workspaceId connects to state changes. Successful GETs and health checks are intentionally quiet.

## Metrics and Prometheus

Prometheus checks each running platform pod every 15 seconds. A 5 GiB volume stores up to seven days of metrics. Prometheus starts removing older blocks at 4 GB to leave room for writes. This disk is separate from Loki and S3.

From this directory, with the forgepods namespace already created, apply the discovery permissions and network policy before enabling metrics.

```sh
kubectl apply -f ../metrics-access.yaml
kubectl apply -k base
```

Use `-k s3` instead for an existing S3 installation. Keep the existing Grafana secret. The policy assumes API traffic on 3001 and metrics on 8081. Review existing policies first since Kubernetes combines their permissions. Never route port 8081 through the public gateway.

Rebuild the application images. Deploy the updated worker manifest with your normal image and environment settings. Its health server now serves metrics too. For the API and job runner, use pod label `app: forgepods-api` or `app: forgepods-jobs` respectively. Add these entries to each application container, keeping its existing ports and variables.

```yaml
ports:
  - {name: metrics, containerPort: 8081}
env:
  - {name: METRICS_PORT, value: "8081"}
```

Open **Dashboards → ForgePods overview** in Grafana. Under **Explore → Prometheus** try:

```promql
up{job="forgepods"}
sum by (route) (rate(forgepods_http_requests_total[5m]))
sum(forgepods_http_in_flight)
sum(increase(forgepods_job_retries_total[1h]))
sum(increase(forgepods_workspace_start_duration_seconds_count[1h]))
```

Each discovered pod should show 1 for up. A missing pod usually means the label or named port is missing. Rate graphs need at least two samples. HTTP metrics exclude probes and editor proxy traffic. Startup time measures successful worker operations through ready, including repairs but excluding queue time. Command retries are separate attempts. Every worker reads the same ready count from PostgreSQL, so the dashboard takes the maximum across workers.

## Alerts

Reapply your existing installation (`kubectl apply -k base` or `kubectl apply -k s3`) and update the worker image. Open **ForgePods overview → Active alerts**. Grafana checks every minute. It flags a service with no reachable metrics for two minutes, an estimated five API 5xx responses in five minutes, or a workspace command exhausting retries in five minutes. All three services must be deployed. Prometheus needs at least two samples to measure an increase.

Email is optional. From this directory, use a private file outside Git containing the sender's Grafana SMTP settings, one per line. Use an authorized sender address and the mail provider's SMTP credentials.

```text
GF_SMTP_ENABLED=true
GF_SMTP_HOST=smtp.example.com:587
GF_SMTP_FROM_ADDRESS=alerts@example.com
GF_SMTP_USER=replace-me
GF_SMTP_PASSWORD=replace-me
GF_SMTP_STARTTLS_POLICY=MandatoryStartTLS
```

Enable the [email recipient](email.yaml) on this dedicated Grafana instance. This installs its default notification policy, grouping each alert and repeating after four hours if still active.

```sh
kubectl -n forgepods-logging create secret generic grafana-smtp --from-env-file="$HOME/forgepods-smtp.env"
kubectl -n forgepods-logging create configmap grafana-email --from-file=email.yaml
kubectl -n forgepods-logging rollout restart deployment/grafana
```
