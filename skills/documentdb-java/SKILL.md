---
name: documentdb-java
description: Adapt Java persistence to Azure DocumentDB using the matching sync, reactive or Spring MongoDB integration.
---

- Inspect Maven/Gradle dependency management and whether the source code uses a synchronous SDK, async SDK or Spring abstractions. Choose the corresponding MongoDB driver or Spring Data MongoDB integration. Reuse/close the client at its existing lifecycle boundary; preserve non-blocking publishers and avoid `.block()` in reactive code.
- Use codecs or explicit BSON document mappings, string `_id`, driver `Filters`, and `find`, `insertOne`, `replaceOne`/`ReplaceOptions` and `deleteOne` as appropriate. Distinguish missing vs duplicate and don't expose persistence metadata in API DTOs.
- Test null, missing and Unicode values whenever they affect the approved identity or persistence contract.
- Use the repository Maven or Gradle wrapper and existing tests when approved. Validate dependency alignment, codecs, cursor/reactive behavior and write results.
