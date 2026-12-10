# DocumentDB Migration Agent extension for VS Code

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

1. Get the **DocumentDB Migration** `.vsix` package or [build it from source](#build-from-source). In the VS Code Command Palette, run **Extensions: Install from VSIX...** and select the package.
2. Open your application workspace. In **DocumentDB Migration Explorer**, select **Start Migration**. You can also right-click the application folder and choose **Migrate to Azure DocumentDB**.
3. Follow the three phases below. You decide when to move forward and what the extension can change.

## How the migration works

| Phase | What to expect |
| --- | --- |
| **Discovery** | Identify the database libraries your application uses, where it reads and writes data, and which local files describe the current schema. No application files are changed. |
| **Assessment** | Review a proposal for the Azure DocumentDB schema, application code, and existing deployment definitions where applicable. The proposal flags compatibility gaps, missing information, and decisions you need to make. |
| **Migration** | Open the migration chat and explicitly approve the scope. The extension updates and validates only the approved paths and reports anything that still needs manual attention. |

Reports are saved in `.documentdb-migrator/` so you can revisit findings, blockers, and next steps. You can work on your current branch; a new Git branch is not required.

## Build from source

If you need to create a VSIX locally, run the following with Node.js 22 or later:

```sh
npm ci
npm run package
```
