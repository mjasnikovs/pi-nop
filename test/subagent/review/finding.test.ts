import {describe, expect, test} from 'bun:test'
import {join} from 'node:path'

import {collect} from '../../../src/subagent/review/change'
import {
    holds,
    locate,
    parseFindings,
    placeOf,
    placeText,
    ruleHolds,
    sourceOf
} from '../../../src/subagent/review/finding'
import {exec, repo} from './repo'

const block = `FINDING: an empty list gives NaN
CAUSE: src/a.js:3 | const x = 1
BREAKS: src/b.js:7 | use(x) | 0`
const finding = {
    claim: 'an empty list gives NaN',
    cause: {path: 'src/a.js', line: 3, quote: 'const x = 1'},
    breaks: {path: 'src/b.js', line: 7, quote: 'use(x) | 0'},
    rule: undefined
}
describe('parseFindings', () => {
    test('reads one block per finding', () => {
        expect(parseFindings(block)).toEqual([finding])
        expect(parseFindings(`Here it is.\n\n${block}\n\n${block}`)).toEqual([finding, finding])
    })

    test('reads a rule in place of BREAKS', () => {
        expect(
            parseFindings('FINDING: x\nCAUSE: a.js:1 | y\nRULE: AGENTS.md | No y | ever.')
        ).toEqual([
            {
                claim: 'x',
                cause: {path: 'a.js', line: 1, quote: 'y'},
                breaks: undefined,
                rule: {path: 'AGENTS.md', quote: 'No y | ever.'}
            }
        ])
    })

    test('a claim over several lines is one claim, and dressed labels are labels', () => {
        const dressed = block
            .replace('gives NaN', 'gives\nNaN')
            .replace('CAUSE:', '**CAUSE:**')
            .replace('src/b.js:7', '`src/b.js:7`')
        expect(parseFindings(dressed)).toEqual([finding])
    })

    test.each(['NONE', '**NONE**', 'I read it all.\n\nNONE'])('%p is no finding', text => {
        expect(parseFindings(text)).toEqual([])
    })

    test.each([
        ['no layout', 'All good.'],
        ['NONE inside a sentence', 'There are NONE here.'],
        ['no CAUSE', 'FINDING: x\nBREAKS: a.js:1 | y'],
        ['neither BREAKS nor RULE', 'FINDING: x\nCAUSE: a.js:1 | y'],
        ['no line number', 'FINDING: x\nCAUSE: a.js | y\nBREAKS: a.js:1 | y'],
        ['no claim', 'FINDING:\nCAUSE: a.js:1 | y\nBREAKS: a.js:1 | y'],
        ['one broken block of two', `${block}\nFINDING: x`]
    ])('%s is not the layout', (_name, text) => {
        expect(parseFindings(text)).toBeUndefined()
    })
})

describe('placeOf', () => {
    test.each([
        ['a.js:3-5 | x', 'x'],
        ['a.js:-3 | x', 'x'],
        ['a.js:3 (deleted) | x', 'x'],
        ['a.js:3 | +3| x', 'x'],
        ['a.js:3 |  3| x', 'x'],
        ['a.js:3 | ', '']
    ])('%p', (row, quote) => {
        expect(placeOf(row)).toEqual({path: 'a.js', line: 3, quote})
    })

    test('a Windows path keeps its drive', () => {
        expect(placeOf('C:\\a.js:3 | x')?.path).toBe('C:\\a.js')
    })
})

describe('locate', () => {
    const changed = async () => {
        const {cwd, write} = repo({
            'a.js': 'return 0\nkeep()\nguard()\n}\nkeep()\n',
            'b.js': 'other()\n'
        })
        write({'a.js': 'return 0\nkeep()\n}\nkeep()\nreturn 0\n'})
        return collect(exec, cwd, {})
    }

    const at = async (path: string, line: number, quote: string) => {
        const change = await changed()
        return locate(change, sourceOf(change.root), {path, line, quote})
    }
    test('an added line is changed, a line left as it was is not', async () => {
        expect(await at('a.js', 5, 'return 0')).toMatchObject({
            line: 5,
            changed: true,
            alone: false
        })
        expect(await at('a.js', 1, 'return 0')).toMatchObject({
            line: 1,
            changed: false,
            alone: false
        })
    })

    test('a deleted line is changed and says that it is gone', async () => {
        const found = await at('a.js', 3, 'guard()')
        expect(found).toMatchObject({line: 3, changed: true, deleted: true})
        expect(placeText(found as never)).toBe('a.js:3 (deleted) | guard()')
    })

    test('of a deleted and a kept line with one number and text, the deleted one is meant', async () => {
        const {cwd, write} = repo({'a.js': 'top()\nsame()\nsame()\n'})
        write({'a.js': 'same()\nsame()\n'})
        const change = {...(await collect(exec, cwd, {}))}
        const gone = {mark: '-' as const, line: 1, text: 'same()'}
        change.files[0]?.hunks[0]?.rows.push(gone)
        const place = {path: 'a.js', line: 1, quote: 'same()'}
        expect(await locate(change, sourceOf(change.root), place)).toMatchObject({deleted: true})
    })

    test('a deleted line is found under the old name of a renamed file', async () => {
        const {cwd, git, write} = repo({'a.js': 'one()\ntwo()\nthree()\nfour()\n'})
        git('mv', 'a.js', 'c.js')
        write({'c.js': 'one()\ntwo()\nthree()\n'})
        const change = await collect(exec, cwd, {})
        const place = {path: 'a.js', line: 4, quote: 'four()'}
        expect(await locate(change, sourceOf(change.root), place)).toMatchObject({deleted: true})
    })

    test('every line of a moved file is changed, also one that was not edited', async () => {
        const {cwd, git} = repo({'a.js': 'one()\ntwo()\n', 'b.js': 'uses(a)\n'})
        git('mv', 'a.js', 'c.js')
        const change = await collect(exec, cwd, {})
        const find = (path: string, line: number, quote: string) =>
            locate(change, sourceOf(change.root), {path, line, quote})
        expect(await find('c.js', 2, 'two()')).toMatchObject({changed: true})
        expect(await find('b.js', 1, 'uses(a)')).toMatchObject({changed: false})
    })

    test('a moved file is found by its old path, until another file is there', async () => {
        const {cwd, git, write} = repo({'a.js': 'one()\ntwo()\n'})
        git('mv', 'a.js', 'c.js')
        const change = await collect(exec, cwd, {})
        const find = () =>
            locate(change, sourceOf(change.root), {path: 'a.js', line: 2, quote: 'two()'})
        expect(await find()).toMatchObject({path: 'c.js', line: 2, changed: true})
        write({'a.js': 'other()\n'})
        expect(await find()).toBeUndefined()
    })

    test('a deleted line of a moved file is found by its old path, with another file there', async () => {
        const {cwd, git, write} = repo({'a.js': 'one()\ntwo()\nthree()\nfour()\n'})
        git('mv', 'a.js', 'c.js')
        write({'a.js': 'other()\n', 'c.js': 'one()\nthree()\nfour()\n'})
        const change = await collect(exec, cwd, {})
        expect(
            await locate(change, sourceOf(change.root), {path: 'a.js', line: 2, quote: 'two()'})
        ).toMatchObject({line: 2, deleted: true, changed: true})
    })

    test('the head row of a moved file stands for its first line', async () => {
        const {cwd, git, write} = repo({'a.js': '{\none()\n}\n'})
        git('mv', 'a.js', 'c.js')
        write({'new.js': 'new()\n'})
        const change = await collect(exec, cwd, {})
        const find = (path: string, quote: string) =>
            locate(change, sourceOf(change.root), {path, line: 0, quote})
        expect(await find('c.js', '<file path="c.js" note="renamed from a.js">')).toMatchObject({
            line: 1,
            quote: '{',
            changed: true
        })
        expect(await find('new.js', '<file path="new.js" note="new">')).toBeUndefined()
    })

    test('a wrong line number goes to the nearest line with that text', async () => {
        expect(await at('a.js', 40, ' `return 0` ')).toMatchObject({line: 5, quote: 'return 0'})
    })

    test('a file outside the change is looked up too', async () => {
        expect(await at('./b.js', 1, 'other()')).toMatchObject({path: 'b.js', changed: false})
    })

    test('an absolute path is read from the root', async () => {
        const change = await changed()
        const place = {path: join(change.root, 'b.js'), line: 1, quote: 'other()'}
        expect(await locate(change, sourceOf(change.root), place)).toMatchObject({path: 'b.js'})
    })

    test('text that is not there, or in another file, is not found', async () => {
        expect(await at('a.js', 1, 'invented()')).toBeUndefined()
        expect(await at('b.js', 1, 'guard()')).toBeUndefined()
        expect(await at('gone.js', 1, 'guard()')).toBeUndefined()
    })

    test('a lone bracket counts only on its own line', async () => {
        expect(await at('a.js', 3, '}')).toMatchObject({line: 3})
        expect(await at('a.js', 2, '}')).toBeUndefined()
    })

    test('with named files every line counts as changed, in other files too', async () => {
        const {cwd} = repo({'a.js': 'x()\n', 'b.js': 'y()\n'})
        const change = await collect(exec, cwd, {files: ['a.js']})
        const find = (path: string, quote: string) =>
            locate(change, sourceOf(change.root), {path, line: 1, quote})
        expect(await find('a.js', 'x()')).toMatchObject({changed: true})
        expect(await find('b.js', 'y()')).toMatchObject({changed: true, alone: true})
    })
})

describe('quotes', () => {
    test('a proof holds when its file has the text, over lines too', async () => {
        const {cwd} = repo({'a.js': 'if (x)\n    return 1\n'})
        const source = sourceOf(cwd)
        expect(await holds(source, {path: 'a.js', quote: 'if (x) return 1'})).toBe(true)
        expect(await holds(source, {path: 'a.js', quote: 'return 2'})).toBe(false)
        expect(await holds(source, {path: 'a.js', quote: ' `` '})).toBe(false)
        expect(await holds(source, {path: 'b.js', quote: 'return 1'})).toBe(false)
    })

    test('a rule holds when that rule file has it', () => {
        const rules = [{path: 'AGENTS.md', text: '- Never call\n  `console` directly.'}]
        const rule = (path: string, quote: string) => ruleHolds(rules, {path, quote}, '/repo')
        expect(rule('./AGENTS.md', 'Never call console directly.')).toBe(true)
        expect(rule('AGENTS.md', 'Never call log.')).toBe(false)
        expect(rule('CLAUDE.md', 'Never call console directly.')).toBe(false)
    })
})
