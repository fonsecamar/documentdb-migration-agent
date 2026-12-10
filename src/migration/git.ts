import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function git(directory: string, ...args: string[]): Promise<string> {
    const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', directory, ...args], {
        timeout: 5000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C' }
    });
    return stdout.replace(/\r?\n$/u, '');
}
