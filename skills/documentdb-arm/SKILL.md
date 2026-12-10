---
name: documentdb-arm
description: Adapt an existing Azure Resource Manager JSON deployment to provision or reference an Azure DocumentDB cluster and hand off schema initialization.
---

- Edit the authoritative ARM templates and parameter definitions, preserving scopes, nested deployment boundaries and outputs. If the JSON is generated from Bicep, edit Bicep instead.
- Use `Microsoft.DocumentDB/mongoClusters` for the target cluster, not Cosmos DB `databaseAccounts` SQL or Mongo child resources. Verify the pinned stable API version, properties and authentication against the [Azure resource reference](https://learn.microsoft.com/en-us/azure/templates/microsoft.documentdb/mongoclusters). For an existing target, consume its approved identifiers/configuration instead of declaring a new cluster.
- Use secure parameters or the existing secret store; never emit credentials in outputs. Preserve approved network and identity controls. Keep the source deployment intact; flag changes that would replace or delete resources.
- If no supported ARM resource covers a schema operation, produce an approved MongoDB-compatible initialization artifact separately. Do not hide DDL in an ARM deployment script. Validate JSON and inspect template/parameter/output references locally; leave deployment and initialization to the operator.
