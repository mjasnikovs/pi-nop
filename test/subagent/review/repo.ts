import {spawn, spawnSync} from 'node:child_process'
import {mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

import type {Exec} from '../../../src/subagent/review/change'
import {tempTree} from '../../tree'

/** Like pi's: no shell, no stdin, and a failed start is exit code 1. */
const exec: Exec = (command, args, options) =>
    new Promise(resolve => {
        const child = spawn(command, args, {
            cwd: options?.cwd,
            signal: options?.signal,
            stdio: ['ignore', 'pipe', 'pipe']
        })
        const read = {stdout: '', stderr: ''}
        child.stdout.on('data', data => (read.stdout += String(data)))
        child.stderr.on('data', data => (read.stderr += String(data)))
        child.once('error', () => resolve({...read, code: 1, killed: false}))
        child.once('close', code => resolve({...read, code: code ?? 0, killed: code === null}))
    })

type Files = Record<string, string | Uint8Array>

const gitIn =
    (cwd: string) =>
    (...args: string[]): string => {
        const identity = ['user.name=dev', 'user.email=dev@example.com', 'commit.gpgsign=false']
        const settings = [...identity, 'core.autocrlf=false'].flatMap(setting => ['-c', setting])
        const {status, stdout, stderr} = spawnSync('git', [...settings, ...args], {
            cwd,
            encoding: 'utf8'
        })
        if (status !== 0) throw new Error(`${args.join(' ')}: ${stderr}`)
        return stdout.trim()
    }

const write = (cwd: string, files: Files): void => {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, path)), {recursive: true})
        writeFileSync(join(cwd, path), text)
    }
}

/** A repository with one commit per entry, on the branch main. */
const repo = (...commits: Files[]) => {
    const cwd = tempTree({})
    const git = gitIn(cwd)
    git('init', '-q', '--template=', '-b', 'main')
    // What a Windows runner's own config would change in the files.
    git('config', 'core.autocrlf', 'false')
    commits.forEach((files, index) => {
        write(cwd, files)
        git('add', '-A')
        git('commit', '-qm', `commit ${String(index + 1)}`)
    })
    return {
        cwd,
        git,
        write: (files: Files) => write(cwd, files),
        remove: (path: string) => rmSync(join(cwd, path), {recursive: true})
    }
}

export {exec, repo}
