# Sandbox Sidecar

This package hosts a lightweight Node.js/TypeScript service that exposes the
`/api/v1/sandboxes/runs` API consumed by OpenTaco. It is responsible for:

1. Accepting Terraform run payloads from the Go backend (archives, state, metadata).
2. Spinning up an execution environment (E2B or a local fallback) to run
   `terraform init/plan/apply`.
3. Streaming logs, plan metadata, and updated state back to the main service.

## Getting Started

### Local Development

```bash
cd sandbox-sidecar
npm install
npm run dev        # hot-reloads with tsx
# or build + run
npm run build
npm start
```

The service listens on `PORT` (default `9100`).

### Docker

```bash
# Build the image
docker build -f Dockerfile_sidecar -t sandbox-sidecar:latest .

# Run the container
docker run -p 9100:9100 \
  -e SANDBOX_RUNNER=e2b \
  -e E2B_API_KEY=your-api-key \
  -e E2B_BAREBONES_TEMPLATE_ID=your-template-id \
  sandbox-sidecar:latest
```

### Using Pre-built Images

```bash
# Pull from GitHub Container Registry
docker pull ghcr.io/diggerhq/sandbox-sidecar:latest

# Run with environment file
docker run -p 9100:9100 \
  --env-file .env \
  ghcr.io/diggerhq/sandbox-sidecar:latest

# Or with Kubernetes/Helm (see helm-charts repo)
helm install taco-sidecar diggerhq/taco-sidecar
```

## Configuration

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port for the sidecar (default `9100`). |
| `SANDBOX_RUNNER` | `e2b` (default) or `boxd`. |
| `E2B_API_KEY` | Required with `e2b`. Your E2B API key. |
| `E2B_BAREBONES_TEMPLATE_ID` | Required with `e2b`. Fallback template ID for runtime installation. |
| `BOXD_API_KEY` | Required with `boxd`. Your boxd API key. |
| `BOXD_ORG` | Optional. boxd org (name or id) to create machines in. |
| `BOXD_REGION` | Optional. Region for the machines, e.g. `fra` or `nyc`. |
| `BOXD_SNAPSHOT` | Optional. Snapshot to start each machine from, e.g. one with Terraform/OpenTofu installed. |
| `BOXD_VCPU`, `BOXD_MEMORY` | Optional. Machine size, e.g. `4` and `16G`. Ignored with `BOXD_SNAPSHOT`. |
| `BOXD_LABELS` | Optional. Extra machine labels, `key=value,key=value`. |
| `BOXD_NAME_PREFIX` | Optional. Machine name prefix (default `opentaco-`). |
| `BOXD_JOB_TIMEOUT_SECONDS` | Optional. Limit for a whole job (default `1500`, at most `86400`). Keep it a few minutes below statesman's `OPENTACO_E2B_POLL_TIMEOUT` (default 30 minutes). |

### Terraform/OpenTofu Version Selection

The sidecar automatically selects the best execution environment:

1. **Pre-built templates** (instant startup): If a template exists for the requested version in `src/templateRegistry.ts`, it's used automatically
2. **Runtime installation** (~1-2 seconds): For versions not in the registry, Terraform/OpenTofu is installed on-demand

**Pre-built versions** (see `templates/manifest.ts`):
- Terraform: 1.0.11, 1.3.9, 1.5.7, 1.8.5
- OpenTofu: 1.6.0, 1.10.0

**Building templates**: Run `npx tsx templates/build-all.ts` from `sandbox-sidecar/` to build and publish all templates defined in `templates/manifest.ts`.

Users specify the version when creating a unit in the UI (defaults to 1.5.7).

### E2B Runner

The sidecar uses E2B sandboxes for secure, isolated Terraform/OpenTofu execution.
Each run creates an ephemeral sandbox, executes the IaC commands, and returns
results. Sandboxes are automatically cleaned up after execution.

### boxd Runner

With `SANDBOX_RUNNER=boxd` the sidecar runs each job in a fresh
[boxd](https://boxd.sh/?ref=digger) machine (a full Ubuntu VM), created with
`isolated: true` so it can't reach your other machines. The runner installs the
requested Terraform/OpenTofu version from the official release zip unless the
machine already has it, runs the commands, and deletes the machine when the job
ends, also when it fails. Each machine also gets a delete-after timer of the
job limit plus 10 minutes, so it goes away even if the sidecar is killed
mid-run. Machines carry the labels `managed-by=opentaco-sidecar` and
`opentaco-job=<job id>`.

To skip the install, start from a snapshot (`BOXD_SNAPSHOT`) whose
`terraform` or `tofu` on `PATH` is the version your units use. Other versions
are still installed at runtime. Build the snapshot on a fresh isolated machine
with nothing else on it: every job runs user Terraform on a copy of it.

```bash
docker run -p 9100:9100 \
  -e SANDBOX_RUNNER=boxd \
  -e BOXD_API_KEY=your-api-key \
  sandbox-sidecar:latest
```

Statesman talks to the sidecar the same way for both runners: keep
`OPENTACO_SANDBOX_PROVIDER=e2b` and point `OPENTACO_E2B_SIDECAR_URL` at the sidecar.

## API Surface

### `POST /api/v1/sandboxes/runs`

Accepts the payload emitted by the Go backend (`operation`, `run_id`, base64
archives, etc.) and responds with the created job ID:

```json
{ "id": "sbx_run_123" }
```

### `GET /api/v1/sandboxes/runs/:id`

Returns the tracked job status:

```json
{
  "id": "sbx_run_123",
  "operation": "plan",
  "status": "succeeded",
  "logs": "...",
  "result": {
    "has_changes": false,
    "plan_json": "<base64 json>",
    "resource_additions": 0,
    "resource_changes": 0,
    "resource_destructions": 0
  }
}
```

`status` transitions through `pending → running → (succeeded|failed)`. On
failure, `error` contains the reason string. A `failed` response never includes
`result`.

## Development Notes

- `npm test` runs the unit tests. `BOXD_E2E=1 BOXD_API_KEY=... npm run smoke:boxd`
  runs real plan, apply and destroy jobs through the boxd runner (it creates and
  deletes 7 machines).

- This package intentionally keeps job state in-memory. Use a persistent store
  (Redis, Postgres) before running multiple replicas.
- E2B sandboxes are ephemeral and isolated - each run gets a fresh environment.
- Pre-built templates provide instant startup; custom versions install at runtime (~1-2s).
