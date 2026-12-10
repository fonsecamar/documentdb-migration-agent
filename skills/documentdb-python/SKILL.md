---
name: documentdb-python
description: Adapt Python persistence to Azure DocumentDB with PyMongo without changing synchronous or asynchronous contracts.
---

- Identify the manifest, runtime and sync or async source SDK. Use `pymongo.MongoClient` or a compatible `pymongo.AsyncMongoClient` in the same factory/lifecycle. Do not wrap blocking I/O inside async handlers. Keep Pydantic/dataclass/API mapping separate from the BSON persistence document.
- Use dict filters `{"_id": identity}`, choose `find_one`, `insert_one`, `replace_one` and `delete_one`, and check counts/duplicate exceptions; iterate or `async for` according to the driver. Pass a connection reference through the project configuration.
- When the approved identity mapping distinguishes null from missing, use a sentinel rather than `dict.get`. Preserve the types required by the source contract.
- Use the project's dependency manager and validate with existing `pytest`/typing commands. Exercise both no-match and duplicate results; verify the actual lifecycle and await behavior for async paths.
