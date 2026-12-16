import {readdir, stat} from 'node:fs/promises'
import {join, relative, resolve, sep} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'

import {textOf} from '../disk'
import {onPath} from '../platform'

enum ChangeErrors {
    NoGit = 'This is not a git repository. Name the files to review in files.',
    Nothing = 'Nothing to review: ',
    NoDefault = 'This branch and the default branch share no commit here. Give the commit to review from in since.',
    Shallow = 'This is a shallow clone with no commit before the last one. Name the files to review in files.',
    BadCommit = 'Not a commit of this repository: ',
    NoFile = 'Not a file or folder: ',
    Git = 'git failed: '
}

type Exec = ExtensionAPI['exec']
type Git = (args: string[]) => Promise<string>

/** A deleted line counts in the old file, every other line in the new one. */
type Row = {mark: '+' | '-' | ' '; line: number; text: string}
/** The lines of the old file a hunk covers. */
type Span = {start: number; count: number}
type Hunk = {old: Span; rows: Row[]}
type ChangedFile = {
    /** From the root, with forward slashes. */
    path: string
    old: string
    note?: string
    hunks: Hunk[]
}

type Change = {
    root: string
    label: string
    files: ChangedFile[]
    /** The commit the files are compared with. Undefined when whole files are reviewed. */
    base?: string
    git?: Git
}

type Target = {
    target?: 'uncommitted' | 'last-commit' | 'branch'
    since?: string
    files?: string[]
}

// Models fill in a parameter they do not need with '' or [].
const filled = ({target, since: from, files}: Target): Target => ({
    target,
    since: from?.trim() === '' ? undefined : from,
    files: files?.length === 0 ? undefined : files
})

const titleOf = (asked: Target | undefined): string => {
    const {target, since: from, files} = filled(asked ?? {})
    return files?.join(', ') ?? from ?? target ?? 'uncommitted'
}

// What a user sets in git config must not change the output, start a program or write the index.
const steady = [
    '--no-optional-locks',
    '--no-pager',
    ...[
        'core.quotePath=false',
        'core.fsmonitor=false',
        'log.showSignature=false',
        'blame.coloring=none'
    ].flatMap(setting => ['-c', setting])
]
const steadyDiff = [
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--no-relative',
    '--find-renames',
    '--submodule=short',
    '--unified=3',
    '--inter-hunk-context=0',
    '--src-prefix=a/',
    '--dst-prefix=b/'
]

const gitIn =
    (exec: Exec, cwd: string, signal: AbortSignal | undefined): Git =>
    async args => {
        const {code, stdout, stderr} = await exec(onPath('git'), [...steady, ...args], {
            cwd,
            signal
        })
        signal?.throwIfAborted()

        if (code !== 0) throw new Error(ChangeErrors.Git + stderr.trim())
        return stdout
    }

const orUndefined = (run: Promise<string>): Promise<string | undefined> =>
    run.then(
        text => text.trim(),
        () => undefined
    )

const lines = (text: string): string[] => {
    const rows = text.split('\n')
    return rows.at(-1) === '' ? rows.slice(0, -1) : rows
}

const wholeFile = async (
    root: string,
    path: string,
    mark: '+' | ' ',
    signal: AbortSignal | undefined
): Promise<ChangedFile> => {
    const text = await textOf(join(root, path), signal)

    if (text === undefined) return {path, old: path, note: 'not a text file', hunks: []}

    const rows = lines(text).map((row, index) => ({mark, line: index + 1, text: row}))
    return {path, old: path, hunks: [{old: {start: 0, count: 0}, rows}]}
}

const hunkHead = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const count = (text: string | undefined): number => (text === undefined ? 1 : Number(text))

// git ends a name that holds a space with a tab, and quotes one that holds a control character.
const named = (text: string): string => {
    const bare = text.replace(/\t$/, '')

    try {
        return bare.startsWith('"') ? (JSON.parse(bare) as string) : bare
    } catch {
        return bare
    }
}

const unprefixed = (name: string): string => name.replace(/^[ab]\//, '')

// Both halves name one file when a section has no other name: a mode change or a binary file.
const headName = (head: string): string => {
    const names = head.slice('diff --git '.length)
    return unprefixed(named(names.slice(0, (names.length - 1) / 2)))
}

const after = (rows: string[], label: string): string | undefined =>
    rows
        .find(row => row.startsWith(label))
        ?.slice(label.length)
        .trim()

const fileHead = (rows: string[]): ChangedFile => {
    const from = after(rows, 'rename from ')
    const to = after(rows, 'rename to ')
    const minus = after(rows, '--- ')
    const plus = after(rows, '+++ ')
    const fallback = headName(rows[0] ?? '')
    const side = (name: string | undefined): string | undefined =>
        name === undefined || name === '/dev/null' ? undefined : unprefixed(named(name))
    const old = side(minus) ?? (from === undefined ? undefined : named(from))
    const path = side(plus) ?? (to === undefined ? undefined : named(to))
    const notes = [
        ...(from === undefined ? [] : [`renamed from ${named(from)}`]),
        ...(after(rows, 'deleted file mode') === undefined ? [] : ['deleted']),
        ...(after(rows, 'new file mode') === undefined ? [] : ['new']),
        ...(after(rows, 'Binary files ') === undefined ? [] : ['not a text file'])
    ]

    return {
        path: path ?? old ?? fallback,
        old: old ?? path ?? fallback,
        ...(notes.length === 0 ? {} : {note: notes.join(', ')}),
        hunks: []
    }
}

const parseHunk = (rows: string[], at: number): {hunk: Hunk; next: number} | undefined => {
    const head = hunkHead.exec(rows[at] ?? '')

    if (head === null) return undefined

    const old = {start: Number(head[1]), count: count(head[2])}
    let oldLine = old.start
    let newLine = Number(head[3])
    let left = old.count + count(head[4])
    let next = at + 1
    const read: Row[] = []

    // Counted, because a deleted line that starts with -- reads like a file header.
    for (; left > 0 && next < rows.length; next += 1) {
        const row = rows[next] ?? ''
        const text = row.slice(1)

        if (row.startsWith('\\')) continue

        if (row.startsWith('+')) {
            read.push({mark: '+', line: newLine, text})
            newLine += 1
            left -= 1
        } else if (row.startsWith('-')) {
            read.push({mark: '-', line: oldLine, text})
            oldLine += 1
            left -= 1
        } else {
            read.push({mark: ' ', line: newLine, text})
            oldLine += 1
            newLine += 1
            left -= 2
        }
    }

    return {hunk: {old, rows: read}, next}
}

const parseDiff = (diff: string): ChangedFile[] => {
    const rows = diff.split('\n')
    const files: ChangedFile[] = []
    let at = rows.findIndex(row => row.startsWith('diff --git '))

    while (at !== -1 && at < rows.length) {
        let end = at + 1
        while (end < rows.length && !/^(?:diff --git |@@ )/.test(rows[end] ?? '')) end += 1

        const file = fileHead(rows.slice(at, end))

        for (let found = parseHunk(rows, end); found; found = parseHunk(rows, end)) {
            file.hunks.push(found.hunk)
            end = found.next
        }

        files.push(file)
        while (end < rows.length && !(rows[end] ?? '').startsWith('diff --git ')) end += 1
        at = end
    }

    return files
}

// pi's exec breaks a character that two chunks of output share, and the file on disk has it whole.
const fromDisk = async (
    root: string,
    file: ChangedFile,
    signal: AbortSignal | undefined
): Promise<ChangedFile> => {
    const text = await textOf(join(root, file.path), signal)

    if (text === undefined) return file

    const onDisk = lines(text)

    // A moved file has no changed line, and a reviewer has to name one.
    if (file.old !== file.path && file.hunks.length === 0) {
        const rows: Row[] = [{mark: ' ', line: 1, text: onDisk[0] ?? ''}]
        return {...file, hunks: [{old: {start: 0, count: 0}, rows}]}
    }

    const whole = (row: Row): Row =>
        row.mark !== '-' && row.text.includes('\uFFFD') ?
            {...row, text: onDisk[row.line - 1] ?? row.text}
        :   row
    return {...file, hunks: file.hunks.map(({old, rows}) => ({old, rows: rows.map(whole)}))}
}

// A new image or an empty new file gives a reviewer nothing to read.
const readable = (files: ChangedFile[]): boolean =>
    files.some(file => file.old !== file.path || file.hunks.some(({rows}) => rows.length > 0))
const names = (listed: string): string[] => listed.split('\0').filter(name => name !== '')

const since = async (
    git: Git,
    root: string,
    base: string,
    signal: AbortSignal | undefined
): Promise<ChangedFile[]> => {
    const tracked = parseDiff(await git(['diff', ...steadyDiff, base, '--']))
    const untracked = names(await git(['ls-files', '--others', '--exclude-standard', '-z']))
        // A nested repository is listed as a folder.
        .filter(path => !path.endsWith('/'))
    const added = await Promise.all(untracked.map(path => wholeFile(root, path, '+', signal)))
    const read = await Promise.all(tracked.map(file => fromDisk(root, file, signal)))
    return [...read, ...added.map(file => ({...file, note: file.note ?? 'new'}))]
}

const topOf = (git: Git): Promise<string | undefined> =>
    orUndefined(git(['rev-parse', '--show-toplevel']))

const objectOf = (git: Git, name: string, kind: 'commit' | 'tree'): Promise<string | undefined> =>
    orUndefined(git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{${kind}}`]))

const commitOf = (git: Git, name: string): Promise<string | undefined> =>
    objectOf(git, name, 'commit')

// pi's exec gives no stdin, so this hashes nothing: the empty tree, in the repository's own format.
const emptyTree = async (git: Git): Promise<string> =>
    (await git(['hash-object', '-t', 'tree', '--stdin'])).trim()

/** Where a review of everything from now on starts. Undefined without git. */
const startOf = async (exec: Exec, cwd: string): Promise<string | undefined> => {
    const git = gitIn(exec, cwd, undefined)

    // git hashes the empty tree outside a repository too.
    if ((await topOf(git)) === undefined) return undefined
    return (await commitOf(git, 'HEAD')) ?? (await orUndefined(emptyTree(git)))
}

const defaultBranch = async (git: Git): Promise<string | undefined> => {
    const remote = await orUndefined(git(['rev-parse', '--abbrev-ref', 'origin/HEAD']))
    const configured = await orUndefined(git(['config', '--get', 'init.defaultBranch']))

    for (const name of [remote, configured, 'main', 'master'])
        if (name !== undefined && (await commitOf(git, name)) !== undefined) return name
    return undefined
}

const walk = async (path: string): Promise<string[]> => {
    if (!(await stat(path)).isDirectory()) return [path]

    const entries = await readdir(path, {withFileTypes: true})
    const inside = entries.filter(
        entry =>
            entry.name !== '.git'
            && entry.name !== 'node_modules'
            && (entry.isDirectory() || entry.isFile())
    )
    return (await Promise.all(inside.map(entry => walk(join(path, entry.name))))).flat()
}

const fromRoot = (root: string, path: string): string => relative(root, path).split(sep).join('/')

const namedFiles = async (
    cwd: string,
    git: Git | undefined,
    paths: string[],
    signal: AbortSignal | undefined
): Promise<string[]> => {
    const found = await Promise.all(
        paths.map(async path => {
            const full = resolve(cwd, path)
            const kind = await stat(full).catch(() => undefined)

            if (kind === undefined) throw new Error(ChangeErrors.NoFile + path)
            if (git === undefined || !kind.isDirectory()) return walk(full)

            // git knows what is ignored in the folder.
            const listed = await orUndefined(
                git(['-C', full, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'])
            )
            if (listed === undefined) return walk(full)

            // git lists a file that is deleted from disk too.
            const there = names(listed).map(name => join(full, name))
            const kinds = await Promise.all(there.map(one => stat(one).catch(() => undefined)))
            return there.filter((_one, index) => kinds[index] !== undefined)
        })
    )
    signal?.throwIfAborted()
    return [...new Set(found.flat())]
}

const wholeFiles = async (
    cwd: string,
    root: string,
    git: Git | undefined,
    paths: string[],
    signal: AbortSignal | undefined
): Promise<Change> => {
    const found = await namedFiles(cwd, git, paths, signal)
    const files = await Promise.all(
        found.map(path => wholeFile(root, fromRoot(root, path), ' ', signal))
    )

    if (!readable(files)) throw new Error(ChangeErrors.Nothing + paths.join(', '))
    return {root, label: paths.join(', '), files}
}

type Base = {base: string; label: string}

const lastCommit = async (git: Git): Promise<Base> => {
    const before = await commitOf(git, 'HEAD~1')
    const shallow = await orUndefined(git(['rev-parse', '--is-shallow-repository']))

    if (before === undefined && shallow === 'true') throw new Error(ChangeErrors.Shallow)
    return {base: before ?? (await emptyTree(git)), label: 'the last commit'}
}

const forkedFrom = (git: Git, name: string): Promise<string | undefined> =>
    orUndefined(git(['merge-base', 'HEAD', name]))

const isBranch = async (git: Git, name: string): Promise<boolean> =>
    Boolean(await orUndefined(git(['rev-parse', '--symbolic-full-name', name])))

const baseOf = async (git: Git, {target, since: from}: Target): Promise<Base> => {
    if (from !== undefined) {
        const base = (await commitOf(git, from)) ?? (await objectOf(git, from, 'tree'))

        if (base === undefined) throw new Error(ChangeErrors.BadCommit + from)

        // A branch may have moved on, and its new commits are no part of this change.
        const forked = (await isBranch(git, from)) ? await forkedFrom(git, from) : undefined
        return {base: forked ?? base, label: `everything since ${from}`}
    }

    if (target === 'last-commit') return lastCommit(git)

    if (target === 'branch') {
        const name = await defaultBranch(git)
        const base = name === undefined ? undefined : await forkedFrom(git, name)

        if (name === undefined || base === undefined) throw new Error(ChangeErrors.NoDefault)
        return {base, label: `this branch since ${name}`}
    }

    const base = (await commitOf(git, 'HEAD')) ?? (await emptyTree(git))
    return {base, label: 'the uncommitted changes'}
}

/** The change is always read from the files on disk, so every quote and line number fits them. */
const collect = async (
    exec: Exec,
    cwd: string,
    asked: Target,
    signal?: AbortSignal
): Promise<Change> => {
    const {target, since: from, files} = filled(asked)
    const top = await topOf(gitIn(exec, cwd, signal))
    signal?.throwIfAborted()
    const root = top === undefined ? cwd : resolve(top)
    const git = top === undefined ? undefined : gitIn(exec, root, signal)

    if (files !== undefined) return wholeFiles(cwd, root, git, files, signal)
    if (git === undefined) throw new Error(ChangeErrors.NoGit)

    const change = async ({base, label}: Base): Promise<Change> => ({
        root,
        label,
        base,
        git,
        files: await since(git, root, base, signal)
    })
    const found = await change(await baseOf(git, {target, since: from}))

    if (readable(found.files)) return found
    if (from !== undefined || (target ?? 'uncommitted') !== 'uncommitted')
        throw new Error(ChangeErrors.Nothing + found.label)

    const last = await change(await lastCommit(git))

    if (!readable(last.files)) throw new Error(ChangeErrors.Nothing + found.label)
    return {...last, label: `${last.label}, because nothing is uncommitted`}
}

const headRow = ({path, note}: ChangedFile): string =>
    `<file path="${path}"${note === undefined ? '' : ` note="${note}"`}>`

const renderFile = (file: ChangedFile): string =>
    [
        headRow(file),
        file.hunks
            .map(({rows}) =>
                rows.map(({mark, line, text}) => `${mark}${String(line)}| ${text}`).join('\n')
            )
            .join('\n...\n'),
        '</file>'
    ].join('\n')

const renderChange = ({files}: Change): string =>
    `<change>\n${files.map(renderFile).join('\n')}\n</change>`

export {
    ChangeErrors,
    collect,
    fromRoot,
    gitIn,
    headRow,
    lines,
    parseDiff,
    renderChange,
    startOf,
    titleOf
}
export type {Change, ChangedFile, Exec, Git, Row, Target}
