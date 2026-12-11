# DocumentDB Migration Agent for VS Code

Prepare your application to move to Azure DocumentDB without leaving VS Code. The extension examines how your application uses its current database, proposes a target schema and code changes, and applies only the changes you approve.

**This extension prepares your application for migration.** It does not deploy Azure resources, run database schema changes, or copy data. Deployment and data transfer are separate steps.

## Migration sources

| Source | Status in the public edition |
| --- | --- |
| Cassandra / DataStax | Supported today |
| Relational databases | Planned; not yet supported |

## Supported languages and deployment templates

| Area | Support in the public edition |
| --- | --- |
| Application languages | Node.js (JavaScript and TypeScript), Python, C#, and Java |
| Deployment definitions | Existing Azure Resource Manager (ARM) templates, Bicep, or Terraform |

## Get started

You'll need VS Code Desktop 1.148 or later, a trusted local workspace containing your application, and a Chat model that supports tool use. Keep any available schema definitions and deployment files in the workspace so the extension can include them in its assessment.

1. Get the **DocumentDB Migration Agent** `.vsix` package or [build it from source](#build-from-source). In the VS Code Command Palette, run **Extensions: Install from VSIX...** and select the package.
2. Open your application workspace. In **DocumentDB Migration Explorer**, select **Start Migration**. You can also right-click the application folder and choose **Migrate to Azure DocumentDB**.
3. Follow the three phases below. You decide when to move forward and what the extension can change.

## How the migration works

| Phase | What to expect |
| --- | --- |
| **Discovery** | Identify the database libraries your application uses, where it reads and writes data, and which local files describe the current schema. No application files are changed. |
| **Assessment** | Review a proposal for the Azure DocumentDB schema, application code, and existing deployment definitions where applicable. The proposal flags compatibility gaps, missing information, and decisions you need to make. |
| **Migration** | Open the migration chat and explicitly approve the scope. The extension updates and validates only the approved paths and reports anything that still needs manual attention. |

Reports are saved in `.documentdb-migrator/` so you can revisit findings, blockers, and next steps. You can work on your current branch; a new Git branch is not required.

If Discovery confirms no supported source, it still completes and its report remains available. Assessment and Migration stay locked with **No supported source found**. If the application also uses a supported source, only that source proceeds; unsupported databases remain documented and out of scope.

### Reusing analysis between phases

Discovery seeds a structured `migration-map.json`; Assessment enriches the same stable operation and infrastructure IDs before saving its final proposal. The map is saved under `.documentdb-migrator/<application-scope>/<phase>/`, alongside the readable reports, and is visible in the Migration Explorer.

The map records workspace-relative files and symbols, distinguishes planned edits from reference-only callers and validation paths, and includes relevant call chains, authoritative IaC modules, initialization/configuration contracts, prerequisites, preserved behavior, tests and unresolved gaps. Call chains are scoped to persistence and deployment integration, not a whole-repository graph. It contains evidence references, not source excerpts, secrets or database records.

At phase startup the agent receives the map revision and reads summary pages or selected IDs through `documentdbMigrationMap`, independently of report attachments. File hashes identify changed, missing or newly created mapped files and affected dependent IDs; only that evidence and unresolved gaps need targeted reanalysis. Hashes do not prove exhaustive coverage or working behavior. Refreshing changed baselines requires explicitly identifying the files that were reverified.

Specialists save detailed findings directly through `documentdbHandoff` into `handoff-<id>.md` fragments under the scoped phase folder, progressively rather than waiting until their final reply. Each fragment holds up to 24 KiB; save responses contain only receipts. Final specialist replies are instructed to stay under 1500 characters with artifact IDs, coverage and critical blockers. The coordinator and subsequent specialists read only relevant IDs and pages (2000 characters by default, maximum 4000), without needing generic file-read tools. Fragment files appear in Explorer but are not automatically attached to new phase chats.

The readable Assessment proposal remains the approval surface. The map is not authorization to edit, and Migration still requires explicit approval in the current chat. Assessment snapshots remain unchanged during implementation; Migration reports track outcomes and Validation checks the same IDs. Older projects can recover a map from existing reports without restarting Discovery. Discovery and Application Plan can upsert assigned map IDs in batches up to 24 KiB, retaining unrelated entries and their hashes. Whole-map saves remain available for consolidation; both use revision-conflict checks. Maps are limited to 256 KiB; reads default to 5 entries, allow up to 50, and reduce page size to fit a 12 KiB response budget. Follow `nextOffset` for summaries and full-ID reads; oversized individual entries must move their detail into handoff fragments.

Migration groups approved changes by owner and shared files, orders batches by their dependencies, and saves progress as batches finish. Independent batches can run in parallel; dependent batches consume saved results rather than repeating discovery. On resume, the agent checks saved outcomes before retrying unfinished work. When validation catches a failure, the agent reruns only the checks affected by the correction.

## Build from source

If you need to create a VSIX locally, run the following with Node.js 22 or later:

```sh
npm ci
npm run package
```
