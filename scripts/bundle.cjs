const { build } = require('esbuild');
const { existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

async function bundle(entry, output, notices) {
    const result = await build({
        entryPoints: [entry],
        outfile: output,
        bundle: true,
        allowOverwrite: true,
        platform: 'node',
        format: 'cjs',
        target: 'node22',
        external: ['vscode'],
        minifyWhitespace: true,
        minifySyntax: true,
        keepNames: true,
        legalComments: 'eof',
        metafile: true
    });

    const packages = new Set();
    for (const input of Object.keys(result.metafile.inputs)) {
        const parts = input.split('/');
        const modules = parts.lastIndexOf('node_modules');
        if (modules < 0) { continue; }
        const end = modules + (parts[modules + 1].startsWith('@') ? 3 : 2);
        packages.add(parts.slice(0, end).join('/'));
    }
    const licenses = [...packages].sort().flatMap(directory => {
        const { name, version, license } = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
        const files = readdirSync(directory).filter(file => /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/iu.test(file));
        return [`${name}@${version} (${license ?? 'see bundled notices'})`, ...files.map(file =>
            readFileSync(path.join(directory, file), 'utf8'))];
    });
    writeFileSync(notices, `${licenses.join('\n\n')}\n`);
}

async function main() {
    await bundle('out/extension.js', 'out/extension.js', 'out/THIRD-PARTY-NOTICES.txt');
    const privateEntry = 'out/migration/sources/private/index.js';
    if (existsSync(privateEntry)) {
        await bundle(privateEntry, privateEntry, 'out/migration/sources/private/THIRD-PARTY-NOTICES.txt');
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
