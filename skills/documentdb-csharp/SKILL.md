---
name: documentdb-csharp
description: Adapt C# persistence to Azure DocumentDB with MongoDB.Driver and the application's existing DI and async patterns.
---

- Replace the source client in the selected persistence layer with a reused `MongoClient`, `IMongoDatabase` and typed `IMongoCollection<T>` via existing DI. Inspect central package configuration. Map a string `[BsonId]` and explicit `[BsonElement]` names to persistent members; do not change HTTP DTO serialization.
- Use typed filter builders with `Find(...).FirstOrDefaultAsync`, `InsertOneAsync`, `ReplaceOneAsync`, and `DeleteOneAsync`; preserve cancellation and map duplicate/not-found behavior at the same seam. Use `IAsyncCursor<T>` and do not assume source continuation tokens are reusable.
- Preserve absent separately from null when the approved identity or persistence contract requires it.
- Run existing `dotnet build` and `dotnet test` only when approved and local. Verify BSON mapping, cancellation and result statuses.
