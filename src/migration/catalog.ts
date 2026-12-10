import { extensions } from 'vscode';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeRoot } from '../runtimePaths';
import { LanguageAdapter, MigrationRegistry, MigrationRecipe, SourceAdapter } from './registry';

interface PrivateSourceModule {
    source: SourceAdapter;
    recipes: MigrationRecipe[];
}
function resolvePrivateModule() {
    const extension = extensions?.getExtension('DocumentDB.documentdb-schema-migrator');
    const root = extension ? join(extension.extensionPath, 'out') : runtimeRoot;
    const modulePath = join(root, 'migration', 'sources', 'private', 'index');
    if (extension) {
        const hasPrivateAgents = extension.packageJSON.contributes?.chatAgents?.some(
            ({ path }: { path: string }) => path.startsWith('./agents/private/'));
        return hasPrivateAgents ? require.resolve(modulePath) : undefined;
    }
    return existsSync(`${modulePath}.ts`) || existsSync(`${modulePath}.js`) ? require.resolve(modulePath) : undefined;
}
const privatePath = resolvePrivateModule();
export const privateSources: PrivateSourceModule | undefined = privatePath ? require(privatePath) : undefined;

const sources: SourceAdapter[] = [
    { id: 'cassandra', label: 'Apache Cassandra / DataStax', skill: 'documentdb-cassandra', agent: 'DocumentDB Cassandra Source' },
    ...(privateSources ? [privateSources.source] : [])
];

const languages: LanguageAdapter[] = [
    { id: 'node', label: 'Node.js (JavaScript/TypeScript)', manifests: ['**/package.json'], targetDriver: 'mongodb', skill: 'documentdb-node' },
    {
        id: 'python', label: 'Python', manifests: ['**/pyproject.toml', '**/requirements*.txt', '**/Pipfile', '**/setup.cfg', '**/setup.py'],
        targetDriver: 'pymongo', skill: 'documentdb-python'
    },
    {
        id: 'csharp', label: 'C#', manifests: ['**/*.csproj', '**/Directory.Packages.props', '**/packages.config'],
        targetDriver: 'MongoDB.Driver', skill: 'documentdb-csharp'
    },
    {
        id: 'java', label: 'Java', manifests: ['**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '**/libs.versions.toml'],
        targetDriver: 'MongoDB Java Sync or Reactive Streams Driver', skill: 'documentdb-java'
    }
];

const recipes: MigrationRecipe[] = [
    { source: 'cassandra', language: 'node', sdkMarkers: ['cassandra-driver'] },
    { source: 'cassandra', language: 'python', sdkMarkers: ['cassandra-driver'] },
    { source: 'cassandra', language: 'csharp', sdkMarkers: ['CassandraCSharpDriver'] },
    { source: 'cassandra', language: 'java', sdkMarkers: ['java-driver-core', 'spring-data-cassandra', 'spring-boot-starter-data-cassandra'] },
    ...(privateSources?.recipes ?? [])
];

export const migrationRegistry = new MigrationRegistry(sources, languages, recipes);

export function detectSdkMarkers(text: string, markers: readonly string[]): string[] {
    return markers.filter(marker => {
        const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^\\w./-])${escaped}(?=$|[^\\w./-])`, 'im').test(text);
    });
}
