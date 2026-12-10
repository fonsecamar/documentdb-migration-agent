export interface TargetCollection {
    database: string;
    collection: string;
    identity: string;
    partitionPaths: string[][];
    indexes: { name: string; keys: [string, 1 | -1][] }[];
    sourceFindings?: {
        estimatedSizeBytes?: number;
        indexing?: { mode?: string; included?: string[]; excluded?: string[]; composite?: string[][]; special: string[] };
    };
}

export function renderDocumentDbScript(collections: readonly TargetCollection[]): string {
    return `// Review before running on Azure DocumentDB. Creates collections/indexes only; no data transfer.
// Configure and verify the target connection outside this script.
(() => {
    const plan = ${JSON.stringify(collections.map(({ database, collection, indexes }) => ({ database, collection, indexes })), null, 2)};
    for (const entry of plan) {
        const database = db.getSiblingDB(entry.database);
        const existing = database.getCollectionInfos({ name: entry.collection })[0];
        if (existing && existing.type !== "collection") {
            throw new Error("Target exists and is not a collection: " + entry.database + "." + entry.collection);
        }
        if (!existing) {
            const result = database.createCollection(entry.collection);
            if (result.ok !== 1) {
                throw new Error("Collection creation failed: " + entry.database + "." + entry.collection);
            }
        }
        const collection = database.getCollection(entry.collection);
        for (const index of entry.indexes) {
            collection.createIndex(Object.fromEntries(index.keys), { name: index.name });
        }
    }
})();
`;
}
