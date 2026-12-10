---
name: documentdb-bicep
description: Adapt existing Bicep modules and parameters to provision or reference Azure DocumentDB without changing deployment tooling.
---

- Keep the existing Bicep module structure, scope and `.bicepparam` conventions. Edit source, not generated ARM JSON. Use `existing` for an approved cluster that must not be modified.
- For a new cluster, declare `Microsoft.DocumentDB/mongoClusters` using a supported stable API version and fields from the [Azure resource reference](https://learn.microsoft.com/en-us/azure/templates/microsoft.documentdb/mongoclusters). Do not carry over Cosmos DB `databaseAccounts` child resources. Pass non-secret outputs to application configuration and preserve approved identity and networking.
- Keep database, collection and index initialization separate when not supported by the resource schema. Prepare the approved MongoDB-compatible artifact and document the invocation order without running it. Do not add a deployment script to execute DDL.
- Validate with local Bicep build or lint where available, and review references and existing-resource behavior. Do not restore external modules, contact Azure or deploy during migration validation.
