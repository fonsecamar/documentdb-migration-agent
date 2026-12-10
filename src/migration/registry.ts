export interface SchemaDiagnostic {
    location: string;
    severity: 'review' | 'blocked';
    message: string;
}

export interface SchemaPlan {
    source: string;
    version: 1;
    diagnostics: SchemaDiagnostic[];
    collections?: TargetCollection[];
    script?: string;
}

export interface SourceAdapter {
    id: string;
    label: string;
    agent: string;
    skill?: string;
    planSchema?: (metadata: unknown) => SchemaPlan;
    connected?: ConnectedSchemaAdapter;
}

export interface ConnectedScope {
    accountId: string;
    database?: string;
    containers?: string[];
}

export interface ConnectedSchemaAdapter {
    credential?: { command: string; configure(context: ExtensionContext): Promise<void> };
    validateScope(scope: ConnectedScope): void;
    read(context: ExtensionContext, scope: ConnectedScope, token: CancellationToken):
        Promise<SchemaPlan | { databases: object } | { containers: object }>;
    planFile(metadata: unknown): SchemaPlan;
    readGuidance?(): Promise<string>;
    sample?(context: ExtensionContext, accountId: string, database: string, collection: string,
        token: CancellationToken): Promise<Record<string, unknown> | null>;
}

export interface LanguageAdapter {
    id: string;
    label: string;
    manifests: readonly string[];
    targetDriver: string;
    skill: string;
}

export interface MigrationRecipe {
    source: string;
    language: string;
    sdkMarkers: readonly string[];
}

function index<T>(values: readonly T[], key: (value: T) => string): ReadonlyMap<string, T> {
    const result = new Map<string, T>();
    for (const value of values) {
        const id = key(value);
        if (result.has(id)) {
            throw new Error(`Duplicate migration registration: ${id}`);
        }
        result.set(id, value);
    }
    return result;
}

export class MigrationRegistry {
    private readonly sources: ReadonlyMap<string, SourceAdapter>;
    private readonly languages: ReadonlyMap<string, LanguageAdapter>;
    private readonly recipes: ReadonlyMap<string, MigrationRecipe>;

    constructor(sources: readonly SourceAdapter[], languages: readonly LanguageAdapter[], recipes: readonly MigrationRecipe[]) {
        this.sources = index(sources, value => value.id);
        this.languages = index(languages, value => value.id);
        this.recipes = index(recipes, value => `${value.source}:${value.language}`);
        for (const recipe of recipes) {
            const source = this.sources.get(recipe.source);
            if (!source || !this.languages.has(recipe.language)) {
                throw new Error(`Invalid migration recipe: ${recipe.source}:${recipe.language}`);
            }
        }
    }

    capabilities() {
        return {
            target: 'Azure DocumentDB',
            dataTransfer: false,
            sources: [...this.sources.values()].map(({ id, label, agent, skill, planSchema, connected }) => ({
                id,
                label,
                agent,
                schema: connected ? 'connected' : planSchema ? 'offline' : 'agent',
                canSample: Boolean(connected?.sample),
                skill,
                applicationLanguages: this.applicationAdapters(id).map(({ language }) => language.id)
            })),
            languages: [...this.languages.values()]
        };
    }

    connectedAdapters() {
        return [...this.sources.values()].flatMap(({ connected }) => connected ? [connected] : []);
    }

    connectedAdapter(source: string): ConnectedSchemaAdapter {
        const adapter = this.sources.get(source)?.connected;
        if (!adapter) {
            throw new Error('Connected planning is not available for this source in this edition. Check migration capabilities.');
        }
        return adapter;
    }

    applicationAdapters(source: string) {
        if (!this.sources.has(source)) {
            throw new Error(`Unknown source database: ${source}`);
        }
        return [...this.languages.values()].flatMap(language => {
            const recipe = this.recipes.get(`${source}:${language.id}`);
            return recipe ? [{ language, recipe }] : [];
        });
    }

    schemaPlanner(source: string) {
        const planner = this.sources.get(source)?.planSchema;
        if (!planner) {
            throw new Error(`Offline schema planning is not registered for ${source}. Check migration capabilities.`);
        }
        return planner;
    }

    sourceSkill(source: string): string | undefined {
        return this.sources.get(source)?.skill;
    }
}

import type { CancellationToken, ExtensionContext } from 'vscode';
import type { TargetCollection } from './target/documentDb';

