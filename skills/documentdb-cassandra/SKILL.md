---
name: documentdb-cassandra
description: Map Cassandra/DataStax CQL and Solr XML schema and application access patterns to Azure DocumentDB.
---

- Derive logical identity from the entire ordered Cassandra primary key, preserving compound partition and clustering keys. Provide a typed, deterministic encoding or an approved compound identity and test distinct partitions containing identical clustering values.
- Inventory CQL DDL, prepared statements, mapper annotations, UDTs, collections, and Solr XML. Distinguish application queries from XML index definitions. Design indexes against observed access paths; Cassandra clustering order and partition traversal are not automatically MongoDB ordering or sharding.
- Verify ordering, pagination, atomic conditional operations, and missing versus null semantics. Do not translate counters, lightweight transactions, logged batches, tombstones, consistency levels, or per-cell TTL without approved proofs. Treat Solr full-text or custom analyzers as separately reviewed capabilities.
- Keep synthetic source/target parity tests for each migrated path. Report ambiguous dynamic CQL and unsupported operations rather than silently dropping behavior. Do not connect to Cassandra or run DDL during migration planning.
