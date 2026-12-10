import type { SchemaPlan } from './registry';

const text = (value: string) => value.replace(/[\r\n]/gu, ' ').replace(/[&<>\\`*_[\]|]/gu, character =>
    `&#${character.charCodeAt(0)};`);

function list(values: readonly string[] | undefined): string {
    return values === undefined ? 'Not reported' : values.length ? values.map(text).join(', ') : 'None reported';
}

export function renderSchemaReport(plan: SchemaPlan, origin: 'file' | 'azure', revision: string,
    syntheticExample?: Record<string, unknown> | null): string {
    const collections = plan.collections ?? [];
    const lines = [
        '# Database schema findings',
        '',
        `- **Source:** ${text(plan.source)}`,
        `- **Evidence:** ${origin === 'file' ? 'User-provided metadata file; not verified against Azure' : 'Azure management metadata'}`,
        `- **Revision:** ${revision}`,
        `- **Coverage:** ${collections.length} collection(s) in this selection`,
        `- **Document example:** ${syntheticExample === undefined ? 'Live sampling was not used for this plan.' :
            syntheticExample === null ? 'The authorized query returned no sample.' :
                'Synthetic example inferred from an authorized sample. All values are fictitious; this is not a copy or a complete schema.'}`,
        '',
        '## Collections',
        ''
    ];
    for (const { database, collection } of collections) { lines.push(`- ${text(`${database}.${collection}`)}`); }
    for (const { database, collection, sourceFindings, partitionPaths, identity, indexes } of collections) {
        const size = sourceFindings?.estimatedSizeBytes;
        const indexing = sourceFindings?.indexing;
        lines.push('', `## ${text(`${database}.${collection}`)}`, '',
            `- **Estimated source size:** ${size === undefined ? 'Not available; metadata did not include a size' :
                `${size.toLocaleString('en-US')} bytes (user-provided estimate)`}`,
            `- **Source partition key (ordered):** ${list(partitionPaths.map(segments => `/${segments.join('/')}`))}`,
            `- **Source indexing mode:** ${indexing?.mode ? text(indexing.mode) : 'Not reported'}`,
            `- **Source included paths:** ${list(indexing?.included)}`,
            `- **Source excluded paths:** ${list(indexing?.excluded)}`,
            `- **Source compound indexes:** ${list(indexing?.composite?.map(fields => fields.join(', ')))}`,
            `- **Special indexes identified:** ${list(indexing?.special)}`,
            `- **Target identity:** ${text(identity)}`,
            '- **Target shard key:** None in generated plan (unsharded by default; sizing decision not validated)',
            '- **Proposed target indexes:**'
        );
        lines.push(...(indexes.length ? indexes.map(index =>
            `  - ${text(index.name)}: ${list(index.keys.map(([field, order]) => `${field} (${order === 1 ? 'asc' : 'desc'})`))}`) :
            ['  - No additional indexes proposed']));
    }
    if (syntheticExample) {
        lines.push('', '## Synthetic document', '', '```json', JSON.stringify(syntheticExample, null, 2), '```');
    }
    lines.push('', '## Findings to review', '');
    for (const diagnostic of plan.diagnostics) {
        lines.push(`- **${diagnostic.severity}:** ${text(diagnostic.location)} — ${text(diagnostic.message)}`);
    }
    return `${lines.join('\n')}\n`;
}
