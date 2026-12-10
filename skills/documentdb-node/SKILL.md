---
name: documentdb-node
description: Adapt JavaScript or TypeScript persistence to Azure DocumentDB with the MongoDB Node.js driver.
---

- Inspect package manifests, module mode, locked runtime and the SDK factory. Replace the selected persistence adapter with a reusable `mongodb` `MongoClient`, wired through the existing composition root and closed on app shutdown. Keep the project's CJS/ESM and async style. Use secret-backed `DOCUMENTDB_URI` or the project's approved configuration mechanism; never add a real URI.
- Model a persistence document separately from API DTOs. For TypeScript, type `_id` as `string` in `Collection<T>` and preserve missing fields in serializers. Use `findOne({ _id })`, `insertOne(doc)`, `replaceOne({ _id }, doc, { upsert: true })` only for intentional upserts, and `deleteOne({ _id })`; distinguish the result counts.
- Parameterize filters with driver objects, use async cursor iteration, and close cursors when abandoning a scan. Implement the approved identity contract with its source-specific validation.
- Update dependencies with the existing package manager only after approval. Run the existing unit tests and TypeScript check when applicable; test duplicate key, missing result, write counts and pagination with synthetic fixtures.
