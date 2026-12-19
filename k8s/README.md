# Workspace isolation rollout

Start on a staging cluster. These files do not install a container runtime, configure a node, grant AWS permissions or change a live cluster on their own. The production worker requires WORKSPACE_RUNTIME_CLASS. Development can use an ordinary local runtime.

## Before updating the worker

1. Back up active legacy PVCs first as described below, then drain workspaces and verify final uploads before removing old storage. Keep failed volumes for retry. Reconciliation replaces pods with older settings, which interrupts terminals and discards temporary files outside /workspace. Keep a known working worker image and settings for rollback.
2. Prepare dedicated Linux nodes with a supported sandbox runtime. The sample in sandbox/runtime.yaml assumes gVisor with the runsc handler. Merge sandbox/kubelet.conf into the node bootstrap configuration. The 512 PID limit covers all processes and threads in each pod, including helpers. Measure typical student builds before tuning it. Verify the live node configuration and runtime support for PID accounting, seccomp and storage before labeling nodes. Do not apply kubelet.conf with kubectl.
3. With NodeRestriction enabled, label only verified nodes with forgepods.dev.node-restriction.kubernetes.io/sandbox=true and taint them with forgepods.dev/workspace=true:NoSchedule. Apply sandbox/runtime.yaml. Test a sandboxed editor and an upload on those nodes before switching the worker. A RuntimeClass alone does not install runsc. Use an equivalent class and adjust the worker setting if the cluster has a different runtime.
4. Check that the StorageClass supports fsGroup or provisions writable volumes for UID/GID 1000. The editor image must support a read-only root, a fresh /home/node and a private /tmp. Use the ForgePods snapshot helper image described below, running as UID 1000. Use trusted immutable images. The editor gets a 1 GiB persistent project volume, 512 MiB temporary home and 256 MiB temporary directory. Kubernetes measures ephemeral storage asynchronously. Test node disk pressure and enforce actual volume size in the storage backend.
5. Apply rbac.yaml and workspace-network.yaml with a network plugin enforcing ingress and egress. Review other policies because allowed traffic is additive. Adapt DNS selectors, public IPv4 exclusions and private S3/STS endpoints to the cluster. Only trusted operators may create pods or assign gateway labels in this namespace. Verify the editor and preview work through the API and that two unrelated test projects cannot connect directly. The default permits public HTTP and HTTPS. Each pod shares a network namespace, including its helpers.
6. On Kubernetes 1.30 or later apply workspace-admission.yaml as a cluster administrator. The binding targets the forgepods namespace. Customize both namespace and account selectors if renamed. Check policy status for warnings. It blocks unexpected editor environment variables and volume mounts after admission webhooks run. Test with the actual identity webhook in staging. Do not put credentials into images.
7. Use a dedicated storage service account with scoped S3 permissions and the IRSA webhook that honors the code-server exclusion. Do not attach node credentials or pod-wide container credentials. Restrict node metadata at the infrastructure layer and verify only the storage helpers receive identity tokens. A shared storage role does not provide per-project IAM isolation. Restrict its scope and validate the intended prefix permissions before accepting untrusted users.
8. Configure the published worker image and secrets in worker.yaml. For production use sandbox/worker-patch.yaml as a strategic merge patch before deploying. For example, render with `kubectl patch --local -f k8s/worker.yaml --type=strategic --patch-file k8s/sandbox/worker-patch.yaml -o yaml` from the repository root. Confirm NODE_ENV=production and the intended runtime class. The patch is not a standalone resource.
9. Verify editor startup, npm, preview, autosync, immediate stop, byte-for-byte reopen, and failed upload recovery with staging S3. Check limits, pod placement, runtime, identity and network enforcement on live pods. If a check fails, pause new launches, keep PVCs, and restore the previous worker settings on a compatible node pool before retrying Stop. Do not remove runtime support while pods still need to flush.

## Regression tests

Run pnpm typecheck and pnpm test with isolated test/compose.yaml dependencies. The integration test uses a simulated Kubernetes API and exercises replacement, storage failure, credential exclusion repair and retries. It cannot establish actual node or AWS isolation.

## Snapshot storage

Build from the orchestrator root with `docker build -t forgepods-storage:snapshots-v1 storage`. For deployment publish it privately and set WORKSPACE_STORAGE_IMAGE to its immutable digest. The local default and legacy amazon/aws-cli:2 setting resolve to forgepods-storage:snapshots-v1. Load the image into development clusters before upgrading. Each storage helper requests 1536 MiB of ephemeral disk and has a 2 GiB limit for archive creation and verification.

All ordinary files under /workspace are included, even ignored files, local Git history, stashes, uncommitted work, dependency trees and build output. Keep secrets out of projects. Directories and Unix permission bits are saved. Links are recorded without copying their targets. Sockets, FIFOs, special privilege bits, ownership, extended attributes, files outside the project and unsaved editor buffers are outside the snapshot. The 1 GiB project limit applies to logical file bytes, including each hard link separately. The helper stops on unreadable files, over 250,000 entries or archives above 1536 MiB. Investigate failed saves before releasing a PVC.

On first start the helper imports existing flat files and starter objects under code/<forge-id>/, then records a baseline. It reserves .forgepods-snapshots-v1/ under that S3 prefix. Do not use this prefix for template objects. Project files within an archive may use any ordinary filename. Previously excluded or already lost files cannot be reconstructed. Back up active legacy PVCs including .git before upgrading. The old Stop routine omits .git. After migration never run the old sync against this prefix because it can delete the snapshot history. Use snapshot export for rollback.

The helper scans after each WORKSPACE_SYNC_INTERVAL_SECONDS pause (default 60 seconds). It skips unchanged trees, retries if a file changes during capture, and always checks the offline tree on Stop. Each changed save uploads a complete compressed archive with SHA-256, then updates history.json using a conditional write. Successful Stop gates PVC removal. Restore verifies the selected archive and stages it before exposing it. Failed restore does not fall back to stale starter files. We retain up to ten distinct Stop or baseline points and three additional autosaves. An unchanged Stop may reuse the latest archive. Storage and bandwidth grow with project size. Monitor costs and helper failures, particularly for large builds.

Use a private encrypted bucket with scoped ListBucket, GetObject, PutObject and DeleteObject permissions for the helper. Use S3 conditional writes and configure lifecycle rules for noncurrent versions if bucket versioning is enabled. Failed index writes or pruning can leave unreferenced objects. Compare the current index before cleaning those up with the Forge stopped. Do not expire referenced archives. Existing Forge deletion removes the entire prefix including snapshots and versions. Maintain independent backups for disaster recovery.

## Operator recovery and export

Use Python 3.13 with storage/requirements.txt installed and an authorized, scoped AWS identity outside the editor. Set AWS_REGION and WORKSPACE_S3_URI to the specific s3://bucket/code/<forge-uuid>/ URI, including the trailing slash. Confirm the owner before accessing backups. Block launches and confirm the Forge is stopped with no pending jobs or retained PVC before recovery.

```sh
python storage/snapshot.py history
python storage/snapshot.py export --version "$VERSION_ID" --output project.tar.gz
python storage/snapshot.py recover --version "$VERSION_ID"
```

History lists newest first with UTC creation time, project bytes and archive size. Export the current head first. Recover verifies the chosen archive and promotes it in history for the next launch. Export alone leaves history unchanged. Treat archives as untrusted, including symlink targets and Git configuration. Inspect only in an isolated environment.

For local regression tests use a disposable Moto server on 127.0.0.1 port 25896, Python 3.13, the storage requirements and Git. Run `PYTHONPATH=storage python -B test/snapshots.py -v`. Tests create random buckets with dummy credentials in this emulator. Dispose of the emulator afterwards.
