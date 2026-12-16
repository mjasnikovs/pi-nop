import {availableParallelism} from 'node:os'

import type {Change, ChangedFile, Git} from './change'

type Past = {path: string; blame: string; commits: {id: string; time: number}[]}

const ranges = (file: ChangedFile): string[] =>
    file.hunks.filter(({old}) => old.count > 0).map(({old}) => `-L${old.start},+${old.count}`)

const pastOf = async (git: Git, base: string, file: ChangedFile): Promise<Past | undefined> => {
    const touched = ranges(file)

    if (touched.length === 0) return undefined

    const blame = await git([
        'blame',
        '-s',
        '--no-textconv',
        ...touched,
        base,
        '--',
        file.old
    ]).catch(() => undefined)

    // Git cannot blame a submodule, nor any file when blame.ignoreRevsFile names a missing one.
    if (blame === undefined) return undefined

    // log refuses a pathspec beside -L, which names the file itself.
    const log = await git([
        'log',
        '--no-patch',
        '--no-color',
        '--format=%ct %h',
        ...touched.map(range => `${range}:${file.old}`),
        base
    ])
    const commits = log
        .split('\n')
        .filter(Boolean)
        .map(row => row.split(' '))
        .map(([time, id]) => ({id: String(id), time: Number(time)}))
    return {path: file.old, blame: blame.trimEnd(), commits}
}

const message = async (git: Git, commit: string): Promise<string> =>
    (await git(['log', '-1', '--no-color', '--format=%h %as %B', commit])).trim()

/** Undefined without old lines. The newest commit messages go in as long as `fits` says so. */
const historyOf = async (
    {git, base, files}: Change,
    fits: (history: string) => boolean
): Promise<string | undefined> => {
    if (git === undefined || base === undefined) return undefined

    const past: Past[] = []
    const atOnce = availableParallelism()

    // One file after the other is slow in a repository with many commits.
    for (let next = 0; next < files.length; next += atOnce) {
        const some = files.slice(next, next + atOnce)
        const found = await Promise.all(some.map(file => pastOf(git, base, file)))
        past.push(...found.filter(one => one !== undefined))
    }

    if (past.length === 0) return undefined

    const render = (messages: string[]): string =>
        [
            '<history>',
            ...past.map(({path, blame}) => `<blame path="${path}">\n${blame}\n</blame>`),
            ...messages.map(text => `<commit>\n${text}\n</commit>`),
            '</history>'
        ].join('\n')
    const messages: string[] = []

    const newestFirst = past
        .flatMap(({commits}) => commits)
        .toSorted((left, right) => right.time - left.time)
        .map(({id}) => id)

    for (const commit of new Set(newestFirst)) {
        const next = [...messages, await message(git, commit)]
        if (!fits(render(next))) break
        messages.push(next.at(-1) ?? '')
    }

    return render(messages)
}

export {historyOf}
