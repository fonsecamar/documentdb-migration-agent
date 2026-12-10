---
name: documentdb-terraform
description: Adapt the existing Terraform modules, provider choices and inputs for Azure DocumentDB without changing state or applying infrastructure.
---

- Keep module and environment layout, resource addresses and pinned provider constraints. Prefer `azurerm_mongo_cluster` only if the pinned AzureRM provider supports the required features; otherwise propose the documented `azapi_resource` for `Microsoft.DocumentDB/mongoClusters` if compatible with the project's provider policy. Check the [Azure resource reference](https://learn.microsoft.com/en-us/azure/templates/microsoft.documentdb/mongoclusters) and the [AzureRM provider reference](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/mongo_cluster) for the applicable versions. Do not silently add or upgrade a provider.
- For an approved existing target, consume approved identifiers or an already-supported data source rather than creating a duplicate. Preserve source resources and state addresses. Flag replacements and state adoption as separate operator decisions; do not read state, import, move state, or hand-edit provider lockfiles.
- Keep secrets out of code and outputs. A sensitive variable does not prevent persistence in Terraform state; preserve the approved authentication and state-security model.
- Do not use Cosmos SQL resources or Terraform provisioners to hide database initialization. Prepare the approved MongoDB-compatible artifact for operations not supported by the management-plane resource and keep its invocation separate.
- Run `terraform fmt -check` and, with providers already locally available, `terraform validate` during the validation phase. Do not initialize a remote backend, run a live plan, apply, or execute database commands.
