import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, realpathSync, rmSync, symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

import {
    ChangeErrors,
    collect,
    parseDiff,
    renderChange,
    startOf
} from '../../../src/subagent/review/change'
import type {Exec, Target} from '../../../src/subagent/review/change'
import {tempTree} from '../../tree'
import {exec, repo} from './repo'

const review = async (cwd: string, target: Target = {}) => {
    const change = await collect(exec, cwd, target)
    return {...change, text: renderChange(change)}
}

const paths = ({files}: {files: {path: string}[]}) => files.map(file => file.path)
const file = (path: string, body: string, note?: string) =>
    `<file path="${path}"${note === undefined ? '' : ` note="${note}"`}>\n${body}\n</file>`
describe('collect', () => {
    test('uncommitted changes: staged, unstaged and new files, each line numbered', async () => {
        const {cwd, git, write} = repo({'a.js': 'one\ntwo\nthree\n', 'b.js': 'x\n'})
        write({'a.js': 'one\n2\nthree\n', 'b.js': 'y\n', 'new dir/c.js': 'new\n'})
        git('add', 'b.js')
        const {text, label} = await review(cwd)
        expect(label).toBe('the uncommitted changes')
        expect(text).toBe(
            [
                '<change>',
                file('a.js', ' 1| one\n-2| two\n+2| 2\n 3| three'),
                file('b.js', '-1| x\n+1| y'),
                file('new dir/c.js', '+1| new', 'new'),
                '</change>'
            ].join('\n')
        )
    })

    test('ignored files and a nested repository are not part of it', async () => {
        const {cwd, git, write} = repo({'.gitignore': 'out\n', 'a.js': 'x\n'})
        write({'out/a.js': 'x', 'nested/b.js': 'x', 'c.js': 'x'})
        git('-C', 'nested', 'init', '-q')
        git('-C', 'nested', 'add', '-A')
        git('-C', 'nested', 'commit', '-qm', 'x')

        expect(paths(await review(cwd))).toEqual(['c.js'])
    })

    test('with nothing uncommitted it is the last commit, and the label says so', async () => {
        const {cwd} = repo({'a.js': 'x\n'}, {'b.js': 'y\n'})
        const found = await review(cwd)
        expect(paths(found)).toEqual(['b.js'])
        expect(found.label).toBe('the last commit, because nothing is uncommitted')
    })

    test('the last commit of a repository with one is compared with nothing', async () => {
        const {cwd} = repo({'a.js': 'x\n'})
        expect(paths(await review(cwd))).toEqual(['a.js'])
        expect(paths(await review(cwd, {target: 'last-commit'}))).toEqual(['a.js'])
    })

    test('the last commit keeps the edits made on top, as the files on disk have them', async () => {
        const {cwd, write} = repo({'a.js': 'x\n'}, {'b.js': 'y\n'})
        write({'a.js': 'z\n'})

        expect(paths(await review(cwd, {target: 'last-commit'}))).toEqual(['a.js', 'b.js'])
    })

    test('a repository with no commits', async () => {
        const {cwd, write} = repo()
        await expect(review(cwd)).rejects.toThrow(ChangeErrors.Nothing)
        write({'a.js': 'x\n'})

        expect(paths(await review(cwd))).toEqual(['a.js'])
    })

    test.each([
        ['main', undefined],
        ['trunk', 'trunk'],
        ['master', undefined]
    ])('a branch is compared with where it left %s', async (name, configured) => {
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('branch', '-m', name)
        if (configured !== undefined) git('config', 'init.defaultBranch', configured)
        else git('config', 'init.defaultBranch', 'nowhere')
        git('checkout', '-qb', 'work')
        write({'b.js': 'x\n'})
        git('add', '-A')
        git('commit', '-qm', 'b')
        git('checkout', '-q', name)
        write({'later.js': 'x\n'})
        git('add', '-A')
        git('commit', '-qm', 'later')
        git('checkout', '-q', 'work')
        write({'c.js': 'x\n'})
        const found = await review(cwd, {target: 'branch'})
        expect(paths(found)).toEqual(['b.js', 'c.js'])
        expect(found.label).toBe(`this branch since ${name}`)
    })

    test('the remote default branch comes first', async () => {
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('update-ref', 'refs/remotes/origin/dev', 'HEAD')
        git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev')
        write({'b.js': 'x\n'})
        git('add', '-A')
        git('commit', '-qm', 'b')

        expect((await review(cwd, {target: 'branch'})).label).toBe('this branch since origin/dev')
    })

    test('a repository with no default branch asks for a commit', async () => {
        const {cwd, git} = repo({'a.js': 'x\n'})
        git('config', 'init.defaultBranch', 'nowhere')
        git('branch', '-m', 'odd')

        await expect(review(cwd, {target: 'branch'})).rejects.toThrow(ChangeErrors.NoDefault)
    })

    test('everything since a commit, committed or not', async () => {
        const {cwd, git, write} = repo({'a.js': 'x\n'}, {'b.js': 'x\n'}, {'c.js': 'x\n'})
        const first = git('rev-parse', 'HEAD~2')
        write({'d.js': 'x\n'})

        expect(paths(await review(cwd, {since: first}))).toEqual(['b.js', 'c.js', 'd.js'])
        await expect(review(cwd, {since: 'nope'})).rejects.toThrow(`${ChangeErrors.BadCommit}nope`)
        await expect(review(cwd, {since: '--output=x'})).rejects.toThrow(ChangeErrors.BadCommit)
    })

    test('nothing since a commit is not turned into the last commit', async () => {
        const {cwd} = repo({'a.js': 'x\n'}, {'b.js': 'x\n'})
        await expect(review(cwd, {since: 'HEAD'})).rejects.toThrow(ChangeErrors.Nothing)
        await expect(review(cwd, {target: 'branch'})).rejects.toThrow(ChangeErrors.Nothing)
    })

    test('a rename, a deleted file, a binary file and odd names', async () => {
        const {cwd, git, write, remove} = repo({
            'old name.js': 'one\ntwo\nthree\nfour\n',
            'gone.js': 'x\n-- y\n',
            'é.js': 'x\n',
            'image.png': new Uint8Array([1, 0, 2])
        })
        git('mv', 'old name.js', 'new name.js')
        write({
            'new name.js': 'one\ntwo\nthree\n4\n',
            'image.png': new Uint8Array([1, 0, 3]),
            'new.png': new Uint8Array([1, 0, 3]),
            'é.js': 'y\n'
        })
        remove('gone.js')
        const {text} = await review(cwd)
        expect(text).toBe(
            [
                '<change>',
                file('gone.js', '-1| x\n-2| -- y', 'deleted'),
                file('image.png', '', 'not a text file'),
                file(
                    'new name.js',
                    ' 1| one\n 2| two\n 3| three\n-4| four\n+4| 4',
                    'renamed from old name.js'
                ),
                file('é.js', '-1| x\n+1| y'),
                file('new.png', '', 'not a text file'),
                '</change>'
            ].join('\n')
        )
    })

    test('lines far apart are shown as parts, and a missing last newline is no line', async () => {
        const rows = Array.from({length: 20}, (_, index) => `line ${String(index + 1)}`)
        const {cwd, write} = repo({'a.js': rows.join('\n')})
        write({'a.js': ['first', ...rows.slice(1, -1), 'last'].join('\n')})

        expect((await review(cwd)).text).toContain(
            ' 4| line 4\n...\n 17| line 17\n 18| line 18\n 19| line 19\n-20| line 20\n+20| last\n</file>'
        )
    })

    test('git settings of the user do not change the output or start a program', async () => {
        const {cwd, git, write} = repo({'a.js': 'x\n\ny\n', '.gitattributes': '*.js diff=odd\n'})
        for (const [key, value] of Object.entries({
            'diff.external': 'false',
            'diff.odd.textconv': 'false',
            'diff.odd.command': 'false',
            'diff.mnemonicPrefix': 'true',
            'diff.noprefix': 'true',
            'diff.suppressBlankEmpty': 'true',
            'diff.context': '0',
            'color.ui': 'always',
            'core.fsmonitor': 'touch started; false',
            'core.quotePath': 'true'
        }))
            git('config', key, value)
        write({'a.js': 'x\n\nz\n'})

        expect((await review(cwd)).text).toContain(file('a.js', ' 1| x\n 2| \n-3| y\n+3| z'))
        expect(existsSync(join(cwd, 'started'))).toBe(false)
    })

    test('from a folder inside the repository the whole repository is read', async () => {
        const {cwd, write} = repo({'a.js': 'x\n', 'sub/b.js': 'x\n'})
        write({'a.js': 'y\n', 'c.js': 'x\n'})
        const change = await review(join(cwd, 'sub'))
        expect(paths(change)).toEqual(['a.js', 'c.js'])
        expect(realpathSync.native(change.root)).toBe(realpathSync.native(cwd))
    })

    test('without git it asks for files', async () => {
        await expect(review(tempTree({'a.js': 'x'}))).rejects.toThrow(ChangeErrors.NoGit)
    })

    test('a new image alone does not hide the last commit', async () => {
        const {cwd, write} = repo({'a.js': 'x\n'}, {'b.js': 'x\n'})
        write({'shot.png': new Uint8Array([1, 0, 2])})

        expect(paths(await review(cwd))).toEqual(['b.js', 'shot.png'])
        await expect(review(cwd, {since: 'HEAD'})).rejects.toThrow(ChangeErrors.Nothing)
    })

    test('an empty new file alone does not hide the last commit', async () => {
        const {cwd, write} = repo({'a.js': 'x\n'}, {'b.js': 'x\n'})
        write({'empty.py': ''})

        expect((await review(cwd)).label).toContain('the last commit')
    })

    test('a moved image alone is a change', async () => {
        const {cwd, git} = repo({'a.png': new Uint8Array([1, 0, 2])})
        git('mv', 'a.png', 'b.png')

        expect((await collect(exec, cwd, {})).files).toMatchObject([{path: 'b.png', old: 'a.png'}])
    })

    test('a rename alone is a change', async () => {
        const {cwd, git} = repo({'a.js': 'x\n'}, {'b.js': 'x\n'})
        git('mv', 'a.js', 'c.js')

        expect((await review(cwd)).label).toBe('the uncommitted changes')
        expect(paths(await review(cwd, {since: 'HEAD'}))).toEqual(['c.js'])
    })

    test.skipIf(process.platform === 'win32')(
        'a symbolic link shows where it points, not what is there',
        async () => {
            const {cwd, git} = repo({'a.js': 'x\n'})
            symlinkSync('a.js', join(cwd, 'link.js'))
            git('add', 'link.js')

            expect(renderChange(await review(cwd))).toContain('+1| a.js')
        }
    )

    test('a cancel while git runs is reported as a cancel', async () => {
        const {cwd} = repo({'a.js': 'x\n'})

        for (const at of [1, 2, 3, 4, 5]) {
            const controller = new AbortController()
            let calls = 0

            const cancelled: Exec = async (command, args, options) => {
                const result = await exec(command, args, options)
                calls += 1
                if (calls !== at) return result
                controller.abort(new Error('cancelled'))
                return {...result, code: 1, killed: true}
            }

            const run = collect(cancelled, cwd, {}, controller.signal)
            await expect(run).rejects.toThrow('cancelled')
        }
    })

    test('a shallow clone has no last commit to compare, and no branch to compare with', async () => {
        const {cwd, git} = repo({'a.js': 'x\n'}, {'a.js': 'y\n'})
        git('checkout', '-qb', 'feature')
        git('commit', '-qm', 'more', '--allow-empty')
        git('checkout', '-q', 'main')
        const clone = join(tempTree({}), 'clone')
        const from = pathToFileURL(cwd).href
        git('clone', '-q', '--depth', '1', '--no-single-branch', from, clone)

        await expect(review(clone)).rejects.toThrow(ChangeErrors.Shallow)
        git('-C', clone, 'checkout', '-q', 'feature')
        await expect(review(clone, {target: 'branch'})).rejects.toThrow(ChangeErrors.NoDefault)
    })

    test('since a branch that moved on leaves its new commits out', async () => {
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('checkout', '-qb', 'feature')
        write({'b.js': 'x\n'})
        git('add', '-A')
        git('commit', '-qm', 'feature')
        git('checkout', '-q', 'main')
        write({'c.js': 'other\n'})
        git('add', '-A')
        git('commit', '-qm', 'main')
        const moved = git('rev-parse', 'HEAD')
        git('checkout', '-q', 'feature')

        expect(paths(await review(cwd, {since: 'main'}))).toEqual(['b.js'])
        expect(paths(await review(cwd, {since: moved}))).toEqual(['b.js', 'c.js'])
    })

    test('a line is read from disk, as pi’s exec can break a character in two', async () => {
        const {cwd, write} = repo({'a.js': 'x\nkept ā\n'})
        write({'a.js': 'new ē\nkept ā\n'})

        const breaking: Exec = async (command, args, options) => {
            const result = await exec(command, args, options)
            return {...result, stdout: result.stdout.replaceAll(/[ēā]/g, '\uFFFD\uFFFD')}
        }
        expect(renderChange(await collect(breaking, cwd, {}))).toContain('+1| new ē\n 2| kept ā')
    })

    test('a git that fails says why', async () => {
        const {cwd} = repo({'a.js': 'x\n'})
        const failing: Exec = async (command, args, options) =>
            args.includes('diff') ?
                {stdout: '', stderr: 'disk full\n', code: 128, killed: false}
            :   exec(command, args, options)
        await expect(collect(failing, cwd, {})).rejects.toThrow(`${ChangeErrors.Git}disk full`)
    })

    test('an abort ends it', async () => {
        const {cwd} = repo({'a.js': 'x\n'})
        await expect(collect(exec, cwd, {}, AbortSignal.abort())).rejects.toThrow('abort')
    })
})

describe('named files', () => {
    test('need no git, skip node_modules and mark no line as added', async () => {
        const cwd = tempTree({'src/a.js': 'x\ny\n', 'src/node_modules/b.js': 'x', 'c.js': 'z'})
        const change = await review(cwd, {files: ['src', 'c.js', './c.js']})
        expect(change.base).toBeUndefined()
        expect(change.text).toBe(
            `<change>\n${file('src/a.js', ' 1| x\n 2| y')}\n${file('c.js', ' 1| z')}\n</change>`
        )
    })

    test('a folder in a repository leaves out what git ignores', async () => {
        const {cwd, write} = repo({'.gitignore': 'out\n', 'src/a.js': 'x\n'})
        write({'src/out/b.js': 'x', 'src/c.js': 'x'})

        expect(paths(await review(cwd, {files: ['src']})).sort()).toEqual(['src/a.js', 'src/c.js'])
    })

    test('a folder leaves out a file deleted from disk', async () => {
        const {cwd} = repo({'src/a.js': 'x\n', 'src/b.js': 'x\n'})
        rmSync(join(cwd, 'src/b.js'))

        expect(paths(await review(cwd, {files: ['src']}))).toEqual(['src/a.js'])
    })

    test('a name that is not there, and a folder with nothing to read', async () => {
        const cwd = tempTree({'a.js': 'x'})
        mkdirSync(join(cwd, 'empty'))

        await expect(review(cwd, {files: ['b.js']})).rejects.toThrow(`${ChangeErrors.NoFile}b.js`)
        await expect(review(cwd, {files: ['empty']})).rejects.toThrow(ChangeErrors.Nothing)
    })

    test('an empty list is no list, and an empty commit no commit', async () => {
        const {cwd} = repo({'a.js': 'x\n'})
        expect((await review(cwd, {files: [], since: ' '})).label).toContain('the last commit')
    })
})

describe('parseDiff', () => {
    test('a quoted name is read, and one that is no JSON stays as it is', () => {
        const section = (name: string) =>
            `diff --git ${name} ${name}\n--- ${name}\n+++ ${name}\n@@ -1 +1 @@\n-x\n+y\n`
        expect(parseDiff(section('"a/q\\"b"'))[0]?.path).toBe('q"b')
        expect(parseDiff(section('"a/\\001b"'))[0]?.path).toBe('"a/\\001b"')
    })

    test('a mode change has no lines and takes its name from the first row', () => {
        const [found] = parseDiff(
            'diff --git a/x y.sh b/x y.sh\nold mode 100644\nnew mode 100755\n'
        )
        expect(found).toEqual({path: 'x y.sh', old: 'x y.sh', hunks: []})
    })

    test('no diff is no file', () => {
        expect(parseDiff('')).toEqual([])
    })
})

describe('startOf', () => {
    test('is the last commit, the empty tree without one, and nothing without git', async () => {
        const {cwd, git} = repo({'a.js': 'x\n'})
        const fresh = repo()
        expect(await startOf(exec, cwd)).toBe(git('rev-parse', 'HEAD'))
        expect(await startOf(exec, tempTree({}))).toBeUndefined()

        const start = await startOf(exec, fresh.cwd)
        fresh.write({'a.js': 'x\n'})
        fresh.git('add', '-A')
        fresh.git('commit', '-qm', 'first')
        fresh.write({'b.js': 'x\n'})

        expect(paths(await review(fresh.cwd, {since: start}))).toEqual(['a.js', 'b.js'])
    })
})
