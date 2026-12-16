import {describe, expect, test} from 'bun:test'

import {collect} from '../../../src/subagent/review/change'
import {historyOf} from '../../../src/subagent/review/history'
import {tempTree} from '../../tree'
import {exec, repo} from './repo'

const always = () => true
const commits = (history: string | undefined) =>
    [...(history ?? '').matchAll(/<commit>\n\S+ \S+ (.+)/g)].map(match => match[1])
describe('historyOf', () => {
    test('blames the old lines and gives every commit that touched them, newest first', async () => {
        const {cwd, write} = repo(
            {'a.js': 'one\ntwo\n', 'b.js': 'x\n'},
            {'a.js': 'one\n2\n'},
            {'b.js': 'y\n'}
        )
        write({'a.js': 'one\ntwo!\n', 'new.js': 'x\n'})
        const history = await historyOf(await collect(exec, cwd, {}), always)
        expect(history).toMatch(/<blame path="a.js">\n\S+ 1\) one\n\S+ 2\) 2\n<\/blame>/)
        expect(history).not.toContain('b.js')
        expect(commits(history)).toEqual(['commit 2', 'commit 1'])
    })

    test('follows a renamed file under its old name', async () => {
        const {cwd, git, write} = repo({'a.js': 'one\ntwo\nthree\n'})
        git('mv', 'a.js', 'b.js')
        write({'b.js': 'one\ntwo\n3\n'})

        expect(commits(await historyOf(await collect(exec, cwd, {}), always))).toEqual(['commit 1'])
    })

    test('gives a commit that touched two files once', async () => {
        const {cwd, write} = repo({'a.js': 'x\n', 'b.js': 'y\n'})
        write({'a.js': 'x!\n', 'b.js': 'y!\n'})

        expect(commits(await historyOf(await collect(exec, cwd, {}), always))).toEqual(['commit 1'])
    })

    test('new files, whole files and a project with no git have none', async () => {
        const {cwd, write} = repo({'a.js': 'x\n'})
        write({'b.js': 'x\n'})

        expect(await historyOf(await collect(exec, cwd, {}), always)).toBeUndefined()
        expect(await historyOf(await collect(exec, cwd, {files: ['a.js']}), always)).toBeUndefined()
        expect(
            await historyOf(await collect(exec, tempTree({'a.js': 'x'}), {files: ['a.js']}), always)
        ).toBeUndefined()
    })

    test('of many files, every one has its blame, in the order of the change', async () => {
        const named = Array.from({length: 70}, (_, index) => `f${String(index + 10)}.js`)
        const all = (text: string) => Object.fromEntries(named.map(name => [name, text]))
        const {cwd, write} = repo(all('x\n'))
        write(all('y\n'))
        const history = (await historyOf(await collect(exec, cwd, {}), always)) ?? ''
        expect([...history.matchAll(/blame path="(.+?)"/g)].map(match => match[1])).toEqual(named)
    })

    test('a changed submodule has none, and the other files keep theirs', async () => {
        const inner = repo({'x.js': 'x\n'})
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner.cwd, 'sub')
        git('commit', '-qm', 'sub')
        write({'a.js': 'y\n', 'sub/x.js': 'y\n'})
        const change = await collect(exec, cwd, {})
        expect(change.files.map(file => file.path)).toEqual(['a.js', 'sub'])
        expect(commits(await historyOf(change, always))).toEqual(['commit 1'])
    })

    test('a newer commit of a later file comes before the old ones of the first', async () => {
        process.env.GIT_COMMITTER_DATE = '2001-01-01T00:00:00Z'
        const {cwd, git, write} = repo({'a.js': 'x\n', 'b.js': 'x\n'})
        delete process.env.GIT_COMMITTER_DATE
        write({'b.js': 'new\n'})
        git('-c', 'user.name=dev', 'commit', '-qam', 'newest')
        write({'a.js': 'y\n', 'b.js': 'y\n'})
        const change = await collect(exec, cwd, {})
        const one = (history: string) => history.split('<commit>').length <= 2
        expect(commits(await historyOf(change, one))).toEqual(['newest'])
    })

    test('blames the lines as they are, not as a text conversion shows them', async () => {
        const {cwd, git, write} = repo({'.gitattributes': '*.js diff=odd\n', 'a.js': 'x\nold\n'})
        git('config', 'diff.odd.textconv', 'echo converted; true')
        git('config', 'blame.coloring', 'highlightRecent')
        write({'a.js': 'x\nnew\n'})
        const history = await historyOf(await collect(exec, cwd, {}), always)
        expect(history).toContain('2) old')
        expect(history).not.toContain('converted')
        expect(history).not.toContain('\u001b')
    })

    test('a blame setting that names a missing file leaves no history and no error', async () => {
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('config', 'blame.ignoreRevsFile', 'missing')
        write({'a.js': 'y\n'})

        expect(commits(await historyOf(await collect(exec, cwd, {}), always))).toEqual([])
    })

    test('leaves out the oldest messages that do not fit, then all of them', async () => {
        const {cwd, write} = repo({'a.js': '1\n'}, {'a.js': '2\n'}, {'a.js': '3\n'})
        write({'a.js': '4\n'})
        const change = await collect(exec, cwd, {})
        expect(commits(await historyOf(change, text => !text.includes('commit 2')))).toEqual([
            'commit 3'
        ])
        expect(commits(await historyOf(change, () => false))).toEqual([])
    })
})
