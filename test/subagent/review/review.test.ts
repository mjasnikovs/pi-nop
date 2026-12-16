import {beforeEach, describe, expect, mock, test} from 'bun:test'
import type {ExtensionAPI, ExtensionContext, ToolDefinition} from '@earendil-works/pi-coding-agent'
import {join} from 'node:path'

import type {SubagentProgress} from '../../../src/subagent/progress'
import type {ReviewDetails} from '../../../src/subagent/review/review'
import type {SendBack, SubagentOptions, SubagentUpdate} from '../../../src/subagent/subagent'
import {tempTree} from '../../tree'
import {getAgentDir, useAgentDir} from '../../agentDir'
import {exec, repo} from './repo'

const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({...actual, getAgentDir}))
useAgentDir()

type Who = 'bugs' | 'comments' | 'history' | 'rules' | 'check'
type Answer = string | Error
/** What each kind of run answers, in order. The last answer stays, and NONE is the default. */
const answers: Partial<Record<Who, Answer[]>> = {}
const runs: {who: Who; task: string; options: SubagentOptions; notes: string[]}[] = []
const restarts = {left: 2}

const whoOf = (task: string): Who => {
    if (task.includes('<claim>')) return 'check'
    if (task.includes('</rules>')) return 'rules'
    if (task.includes('</history>')) return 'history'
    return task.includes('Find code comments') ? 'comments' : 'bugs'
}

const runSubagent = mock(
    async (
        task: string,
        signal: AbortSignal | undefined,
        onUpdate: SubagentUpdate,
        options: SubagentOptions,
        sendBack?: SendBack
    ) => {
        const who = whoOf(task)
        const run = {who, task, options, notes: [] as string[]}
        runs.push(run)
        const script = answers[who] ?? []

        for (let left = restarts.left; ; left -= 1) {
            signal?.throwIfAborted()
            const answer = (script.length > 1 ? script.shift() : script[0]) ?? 'NONE'

            if (answer instanceof Error) throw answer
            onUpdate?.({type: 'started'})
            onUpdate?.({
                type: 'turn',
                text: answer,
                details: {assistantMessages: 1, restarts: run.notes.length} as never
            })

            const note = left > 0 ? await sendBack?.(answer, []) : undefined
            if (note === undefined) return {text: answer, ran: [], details: {} as never}
            run.notes.push(note)
        }
    }
)
const realSubagent = await import('../../../src/subagent/subagent')
await mock.module('../../../src/subagent/subagent', () => ({...realSubagent, runSubagent}))
const {
    default: register,
    reviewDefinition,
    ReviewErrors,
    reviewName
} = await import('../../../src/subagent/review/review')
const {RejectErrors} = await import('../../../src/subagent/review/rejected')
const {noLayout, noProof} = await import('../../../src/subagent/review/round')
const entries: unknown[] = []
const model = {provider: 'fake', id: 'fake', contextWindow: 100_000}
const ctxIn = (cwd: string, over: object = {}) =>
    ({
        cwd,
        model,
        ui: {notify: () => undefined},
        sessionManager: {getBranch: () => entries},
        ...over
    }) as unknown as ExtensionContext
const tool = reviewDefinition(exec)

const review = async (
    cwd: string,
    params: object = {},
    {signal, onUpdate, over}: {signal?: AbortSignal; onUpdate?: unknown; over?: object} = {}
) => {
    const result = await tool.execute(
        'id',
        params as never,
        signal,
        onUpdate as never,
        ctxIn(cwd, over) as never
    )
    const message = {role: 'toolResult', toolName: reviewName, isError: false, ...result}
    entries.push({type: 'message', message})
    const [part] = result.content
    return {
        text: part?.type === 'text' ? part.text : '',
        details: result.details as ReviewDetails
    }
}

const claim = (cause: string, breaks = cause, words = 'it breaks') =>
    `FINDING: ${words}\nCAUSE: ${cause}\nBREAKS: ${breaks}`
const ruling = (said: string, evidence: string) =>
    `HOLDS: ${said}\nWHY: because\nEVIDENCE: ${evidence}`
const added = 'a.js:2 | added()'

const project = () => {
    const made = repo({'a.js': 'old()\nkept()\n', 'b.js': 'uses(a)\n'})
    made.write({'a.js': 'old()\nadded()\nkept()\n'})
    return made
}

const ran = (who: Who) => runs.filter(run => run.who === who)
beforeEach(() => {
    for (const who of Object.keys(answers) as Who[]) delete answers[who]
    runs.length = 0
    entries.length = 0
    restarts.left = 2
})

describe('reviewers', () => {
    test('read the same change first and the same system prompt, so a cache serves them all', async () => {
        const {cwd, write} = project()
        write({'AGENTS.md': '- Never call added().\n'})
        const {text} = await review(cwd)
        expect(runs.map(run => run.who).sort()).toEqual(['bugs', 'comments', 'history', 'rules'])
        expect(new Set(runs.map(run => run.task.split('</change>')[0])).size).toBe(1)
        expect(new Set(runs.map(run => run.options.prompt)).size).toBe(1)
        expect(runs[0]?.options.tools).toEqual(['read', 'grep', 'find', 'ls'] as never)
        expect(text).toBe('Reviewed the uncommitted changes.\n\nBUGS: none')
    })

    test('with no rule file and no history only two run', async () => {
        const cwd = tempTree({'a.js': 'x()\n'})
        await review(cwd, {files: ['a.js']})

        expect(runs.map(run => run.who).sort()).toEqual(['bugs', 'comments'])
    })

    test('the rules are those of every folder above a changed file', async () => {
        const {cwd, write} = project()
        write({
            'AGENTS.md': 'Top.',
            'sub/CLAUDE.md': 'Sub.',
            'sub/c.js': 'x',
            'other/AGENTS.md': 'x'
        })
        await review(cwd, {files: ['sub/c.js']})

        expect(ran('rules')[0]?.task).toContain('<file path="AGENTS.md">\nTop.\n</file>')
        expect(ran('rules')[0]?.task).toContain('<file path="sub/CLAUDE.md">\nSub.\n</file>')
        expect(ran('rules')[0]?.task).not.toContain('other/')
    })

    test('started in a folder of the repository they read from its root', async () => {
        const {cwd, write} = project()
        write({'sub/c.js': 'x\n'})
        await review(join(cwd, 'sub'))

        expect(join(runs[0]?.options.cwd ?? '')).toBe(join(cwd))
    })

    test('a change too big for the model is refused with its size, before any run', async () => {
        const {cwd} = project()
        await expect(
            review(cwd, {}, {over: {model: {...model, contextWindow: 20}}})
        ).rejects.toThrow(new RegExp(`^${ReviewErrors.TooBig}\\d+$`))
        expect(runs).toEqual([])
    })

    test('history that does not fit beside the change is left out', async () => {
        const message = 'long '.repeat(3000)
        const {cwd, git, write} = repo({'a.js': 'x\n'})
        git('commit', '-q', '--amend', '-m', message)
        write({'a.js': `${'y '.repeat(6000)}\n`})
        await review(cwd, {}, {over: {model: {...model, contextWindow: 9000}}})

        expect(runs.some(run => run.task.includes('<blame'))).toBe(true)
        expect(runs.some(run => run.task.includes('long long'))).toBe(false)
    })

    test('a blame that does not fit leaves the history reviewer out, and the report says so', async () => {
        const rows = Array.from({length: 400}, (_, index) => `row${String(index)}`)
        const {cwd, write} = repo({'a.js': rows.join('\n')})
        write({'a.js': 'x\n'})
        const {text} = await review(cwd, {}, {over: {model: {...model, contextWindow: 4000}}})
        expect(ran('history')).toEqual([])
        expect(text).toStartWith('Reviewed the uncommitted changes, without its history, which')
        expect(text).toEndWith('BUGS: none')
    })

    test('with no model there is no review', async () => {
        await expect(review(project().cwd, {}, {over: {model: undefined}})).rejects.toThrow(
            'No model selected'
        )
    })
})

describe('labels', () => {
    test('a claim on a changed line that the check confirms is a bug', async () => {
        answers.bugs = [claim(added, 'b.js:1 | uses(a)')]
        answers.check = [ruling('yes', 'b.js:1 | uses(a)')]
        const {text} = await review(project().cwd)
        expect(text).toBe(
            [
                'Reviewed the uncommitted changes.',
                'BUGS: 1\n1. a.js:2 | added()\n   it breaks\n   Breaks: b.js:1 | uses(a)\n   Check: because'
            ].join('\n\n')
        )
    })

    test('a claim the check does not confirm is a speculation', async () => {
        answers.bugs = [claim(added)]
        answers.check = [ruling('no', added)]
        const {text} = await review(project().cwd)
        expect(text).toContain('BUGS: none\n\nSPECULATIONS, not confirmed: 1\n1. a.js:2 | added()')
    })

    test('a check that clears a bug with an invented line is asked again', async () => {
        answers.bugs = [claim(added)]
        answers.check = [ruling('no', 'b.js:1 | guarded(a)'), ruling('yes', added)]
        const {text} = await review(project().cwd)
        expect(ran('check')[0]?.notes[0]).toContain('b.js:1 | guarded(a) is not in the code')
        expect(text).toContain('BUGS: 1')
    })

    test('a cause outside the change is pre-existing and is not checked', async () => {
        answers.bugs = [claim('a.js:1 | old()', added)]
        const {text} = await review(project().cwd)
        expect(text).toContain('BUGS: none\n\nPRE-EXISTING, not caused by this change: 1')
        expect(ran('check')).toEqual([])
    })

    test('a broken rule is a nit and is not checked, whoever reports it', async () => {
        const {cwd, git, write} = project()
        write({'AGENTS.md': '- Never call added().\n- Never call old().\n'})
        git('add', 'AGENTS.md')
        git('commit', '-qm', 'rules')
        answers.rules = [
            [
                'FINDING: calls it\nCAUSE: a.js:2 | added()\nRULE: AGENTS.md | Never call added().',
                'FINDING: calls it\nCAUSE: a.js:1 | old()\nRULE: AGENTS.md | Never call old().',
                'FINDING: again\nCAUSE: a.js:2 | added()\nRULE: AGENTS.md | Never call added().'
            ].join('\n')
        ]
        answers.bugs = [claim(added, 'AGENTS.md:1 | - Never call added().', 'breaks a rule')]
        const {text} = await review(cwd)
        expect(text).toContain('BUGS: none\n\nNITS: 1\n1. a.js:2 | added()\n')
        expect(text.split('Rule: AGENTS.md | Never call added().')).toHaveLength(2)
        expect(text).toContain('PRE-EXISTING, not caused by this change: 1\n1. a.js:1 | old()')
        expect(ran('check')).toEqual([])
    })

    test('a broken line in a document that is no rule file is checked as any other', async () => {
        const {cwd, write} = repo({'a.js': 'old()\n', 'README.md': 'a.js never adds\n'})
        write({'a.js': 'old()\nadded()\n'})
        answers.bugs = [claim(added, 'README.md:1 | a.js never adds')]
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('BUGS: 1')
    })

    test('an import that a pure move breaks is checked, and a bug', async () => {
        const {cwd, git} = repo({'a.js': 'one()\ntwo()\n', 'b.js': 'import a.js\n'})
        git('mv', 'a.js', 'c.js')
        answers.bugs = [claim('c.js:1 | one()', 'b.js:1 | import a.js')]
        answers.check = [ruling('yes', 'b.js:1 | import a.js')]

        expect((await review(cwd)).text).toContain('BUGS: 1\n1. c.js:1 | one()')
        expect(ran('bugs')[0]?.task).toContain('note="renamed from a.js">\n 1| one()\n</file>')
    })

    test('two claims on one line are checked once and listed as one', async () => {
        answers.bugs = [claim(added, added, 'first')]
        answers.comments = [claim('a.js:9 | added()', 'b.js:1 | uses(a)', 'second')]
        answers.check = [ruling('yes', added)]
        const {text} = await review(project().cwd)
        expect(ran('check')).toHaveLength(1)
        expect(ran('check')[0]?.task).toContain('first')
        expect(ran('check')[0]?.task).toContain('second')
        expect(text).toContain(
            'BUGS: 1\n1. a.js:2 | added()\n   first\n   second\n   Breaks: b.js:1 | uses(a)\n'
        )
    })
})

describe('quotes', () => {
    const fake = 'a.js:2 | invented()'
    test('one that is not in the code goes back to the reviewer', async () => {
        answers.bugs = [claim(fake), claim(added)]
        answers.check = [ruling('yes', added)]
        const {text} = await review(project().cwd)
        expect(ran('bugs')[0]?.notes[0]).toContain(`SYSTEM NOTE: ${fake} is not in the code`)
        expect(text).toContain('BUGS: 1')
    })

    test.each([
        ['cause', claim(fake)],
        ['broken line', claim(added, fake)]
    ])('a %s still fake once the restarts are spent is a speculation', async (_name, text) => {
        answers.bugs = [text]
        const found = await review(project().cwd)
        expect(ran('bugs')[0]?.notes).toHaveLength(2)
        expect(ran('check')).toEqual([])
        expect(found.text).toContain('BUGS: none\n\nSPECULATIONS, not confirmed: 1')
        expect(found.text).toContain('Check: its lines could not be checked against the code')
    })

    test('a rule that no rule file holds is a speculation', async () => {
        const {cwd, write} = project()
        write({'AGENTS.md': 'Be kind.'})
        answers.rules = [`FINDING: x\nCAUSE: ${added}\nRULE: AGENTS.md | Never call added().`]
        const {text} = await review(cwd)
        expect(ran('rules')[0]?.notes[0]).toContain('AGENTS.md | Never call added(). is not in')
        expect(text).toContain('SPECULATIONS, not confirmed: 1')
    })

    test('the wrong layout for the reviewer goes back', async () => {
        const {cwd, write} = project()
        write({'AGENTS.md': 'Be kind.'})
        answers.rules = [claim(added), 'NONE']
        answers.bugs = [`FINDING: x\nCAUSE: ${added}\nRULE: AGENTS.md | Be kind.`, 'NONE']
        await review(cwd)

        expect(ran('rules')[0]?.notes[0]).toContain('did not follow the layout')
        expect(ran('bugs')[0]?.notes[0]).toContain('did not follow the layout')
    })

    test.each([
        ['with no proof', 'HOLDS: yes\nWHY: because\nEVIDENCE: the code', 'layout'],
        ['with a fake proof', ruling('yes', fake), 'is not in the code']
    ])('a check %s confirms nothing', async (_name, answer, note) => {
        answers.bugs = [claim(added)]
        answers.check = [answer]
        const {text} = await review(project().cwd)
        expect(ran('check')[0]?.notes[0]).toContain(note)
        expect(text).toContain(`SPECULATIONS, not confirmed: 1\n1. a.js:2 | added()`)
        expect(text).toContain(`Check: ${noProof}`)
    })
})

describe('failures', () => {
    test('a check that never follows the layout ruled on nothing, so the round is not complete', async () => {
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added).replace('HOLDS', 'HOLLS')]
        const {text} = await review(project().cwd)
        expect(ran('check')[0]?.notes[0]).toContain('HOLDS: yes or no')
        expect(text).toContain(`NOT COMPLETE: the check of ${added} failed`)
        expect(text).not.toContain('BUGS: none')
    })

    test('a failed reviewer makes the round not complete, and it never says that there are no bugs', async () => {
        answers.history = [new Error('killed')]
        const {text} = await review(project().cwd)
        expect(text).toContain('NOT COMPLETE: the history reviewer failed (killed). Run the')
        expect(text).not.toContain('BUGS: none')
    })

    test('what the others found is still listed', async () => {
        answers.history = ['no layout at all']
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added)]
        const {text} = await review(project().cwd)
        expect(text).toContain(`the history reviewer failed (${noLayout})`)
        expect(text).toContain('BUGS: 1')
    })

    test('when all of them fail the call fails', async () => {
        for (const who of ['bugs', 'comments', 'history'] as const)
            answers[who] = [new Error('no server')]

        await expect(review(project().cwd)).rejects.toThrow(
            `${ReviewErrors.Failed}the bugs reviewer failed (no server); the comments`
        )
    })

    test('a failed check leaves a speculation, and the round is not complete', async () => {
        answers.bugs = [claim(added)]
        answers.check = [new Error('killed')]
        const {text} = await review(project().cwd)
        expect(text).toContain('Check: the check failed: killed')
        expect(text).toContain(`NOT COMPLETE: the check of ${added} failed. Run the review again.`)
        expect(text).not.toContain('BUGS: none')
    })

    test('an abort ends the review as an abort', async () => {
        const stop = new AbortController()
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added)]
        const aborting = review(
            project().cwd,
            {},
            {
                signal: stop.signal,
                onUpdate: (update: {content: {text: string}[]}) => {
                    if (update.content[0]?.text.startsWith('claims checked: 0')) stop.abort()
                }
            }
        )
        await expect(aborting).rejects.toThrow('Subagent aborted')
        await expect(review(project().cwd, {}, {signal: AbortSignal.abort()})).rejects.toThrow(
            'abort'
        )
    })

    test('an abort while the reviewers run is an abort too', async () => {
        const stop = new AbortController()
        runSubagent.mockImplementationOnce(() => {
            stop.abort()
            return Promise.reject(new Error('x'))
        })

        await expect(review(project().cwd, {}, {signal: stop.signal})).rejects.toThrow(
            'Subagent aborted'
        )
    })
})

describe('a rejected bug', () => {
    const proof = {file: 'b.js', quote: 'uses(a)'}
    const rejected = [{bug: 'a.js:2', ...proof}]

    const first = async () => {
        const made = project()
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added)]
        await review(made.cwd)
        runs.length = 0
        return made
    }
    test('goes to the check with the proof in view, and upheld it is a speculation', async () => {
        const {cwd} = await first()
        answers.check = [ruling('no', added)]
        const {text} = await review(cwd, {rejected})
        expect(ran('check')).toHaveLength(1)
        expect(ran('check')[0]?.task).toContain('<proof path="b.js">\nuses(a)\n</proof>')
        expect(text).toContain('BUGS: none\n\nSPECULATIONS, not confirmed: 1')
    })

    test('is checked when no reviewer reports it again', async () => {
        const {cwd} = await first()
        answers.bugs = ['NONE']
        const {text} = await review(cwd, {rejected})
        expect(ran('check')[0]?.task).toContain('it breaks')
        expect(text).toContain('BUGS: 1')
    })

    test('upheld, it does not come back as a bug, also when its line moved', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'a.js': 'new()\nold()\nadded()\nkept()\n'})
        answers.bugs = [claim('a.js:3 | added()')]
        answers.check = [ruling('yes', 'a.js:3 | added()')]
        runs.length = 0

        for (const params of [{}, {}, {rejected}]) {
            const {text} = await review(cwd, params)
            expect(text).toContain('BUGS: none\n\nSPECULATIONS, not confirmed: 1')
            expect(text).toContain('Rejected before: b.js | uses(a)')
        }

        expect(ran('check')).toEqual([])
    })

    test('comes back once the proof is gone from the code', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'b.js': 'other()\n'})
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('BUGS: 1')
    })

    test('another line with the same text is another bug', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'a.js': 'old()\nadded()\nkept()\nadded()\n'})
        answers.bugs = [claim('a.js:4 | added()')]
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('BUGS: 1\n1. a.js:4')
    })

    test.each([
        ['an error', new Error('no server')],
        ['no proof', 'HOLDS: yes\nWHY: because\nEVIDENCE: the code']
    ])('is not upheld by a check that ended in %s', async (_name, answer) => {
        const {cwd} = await first()
        answers.check = [answer]
        await review(cwd, {rejected})
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('BUGS: 1')
    })

    test('upheld, another bug on its line is still checked, with the proof in view', async () => {
        const {cwd} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        answers.bugs = [claim(added, 'a.js:1 | old()', 'another bug')]
        answers.check = [ruling('yes', added)]
        runs.length = 0

        expect((await review(cwd)).text).toContain('BUGS: 1')
        expect(ran('check')[0]?.task).toContain('<proof path="b.js">')
    })

    test('is checked at its own line when edits moved an equal line to its number', async () => {
        const {cwd, write} = repo({'a.js': 'first()\n', 'b.js': 'uses(a)\n'})
        write({'a.js': 'one()\nsame()\ntwo()\nsame()\nthree()\n'})
        answers.bugs = [claim('a.js:4 | same()')]
        answers.check = [ruling('yes', 'a.js:4 | same()')]
        await review(cwd)
        write({'a.js': 'new()\nnew2()\none()\nsame()\ntwo()\nsame()\nthree()\n'})
        answers.bugs = ['NONE']
        runs.length = 0
        await review(cwd, {rejected: [{...proof, bug: 'a.js:4'}]})

        expect(ran('check').map(run => run.task.includes('a.js:6 | same()'))).toEqual([true])
    })

    test('is ruled on beside another claim on its line', async () => {
        const {cwd} = await first()
        answers.bugs = [claim(added, 'a.js:1 | old()', 'another bug')]
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})

        expect(ran('check')[0]?.task).toContain('it breaks')
        expect(ran('check')[0]?.task).toContain('another bug')
        runs.length = 0
        answers.bugs = [claim(added)]

        expect((await review(cwd)).text).toContain('Rejected before: b.js | uses(a)')
        expect(ran('check')).toEqual([])
    })

    test('upheld by one of two reviews in one reply, it stays so', async () => {
        const {cwd} = await first()
        answers.check = [ruling('no', added)]
        const before = [...entries]
        await review(cwd, {rejected})
        const mine = entries.at(-1)
        entries.splice(0, entries.length, ...before)
        answers.bugs = ['NONE']
        await review(cwd, {files: ['b.js']})
        entries.splice(-1, 0, ...(mine === undefined ? [] : [mine]))
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('Rejected before: b.js | uses(a)')
    })

    test('is checked at its own line when copied code has its twin', async () => {
        const {cwd, write} = repo({'a.js': 'old()\n', 'b.js': 'uses(a)\n'})
        write({'a.js': 'x()\nsame()\ny()\nx()\nsame()\ny()\n'})
        const [one, two] = ['a.js:2 | same()', 'a.js:5 | same()']
        answers.bugs = [`${claim(one)}\n${claim(two)}`]
        answers.check = [ruling('yes', one), ruling('yes', two)]
        await review(cwd)
        runs.length = 0
        answers.check = [ruling('yes', one), ruling('no', added)]
        await review(cwd, {rejected: [{...proof, bug: 'a.js:5'}]})

        expect(ran('check').map(run => run.task.includes('<proof'))).toEqual([false, true])
    })

    test('can be named from the folder pi started in, or from the root as reported', async () => {
        const {cwd, write} = repo({'pkg/a.js': 'old()\n', 'pkg/b.js': 'uses(a)\n'})
        write({'pkg/a.js': 'old()\nadded()\n'})
        const pkg = join(cwd, 'pkg')
        answers.bugs = [claim('pkg/a.js:2 | added()')]
        answers.check = [ruling('yes', 'pkg/a.js:2 | added()')]
        await review(pkg)

        for (const [bug, file] of [
            ['a.js:2', 'b.js'],
            ['pkg/a.js:2', 'pkg/b.js']
        ] as const) {
            runs.length = 0
            entries.length = 1
            await review(pkg, {rejected: [{bug, file, quote: 'uses(a)'}]})
            expect(ran('check')[0]?.task).toContain('<proof path="pkg/b.js">')
        }
    })

    test('on a deleted line can be named without saying deleted', async () => {
        const {cwd, write} = repo({'a.js': 'x()\nguard()\n', 'b.js': 'uses(a)\n'})
        write({'a.js': 'x()\n'})
        answers.bugs = [claim('a.js:2 (deleted) | guard()', 'a.js:1 | x()')]
        answers.check = [ruling('yes', 'a.js:1 | x()')]
        await review(cwd)
        answers.check = [ruling('no', added)]

        expect((await review(cwd, {rejected: [{...proof, bug: 'a.js:2'}]})).text).toContain(
            'BUGS: none'
        )
    })

    test('upheld, the same line of another file is still checked', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'c.js': 'old()\nadded()\n'})
        answers.bugs = [claim('c.js:2 | added()')]
        answers.check = [ruling('yes', 'c.js:2 | added()')]

        expect((await review(cwd)).text).toContain('BUGS: 1')
    })

    test('shows the checker where it breaks now, after lines moved', async () => {
        const {cwd, write} = project()
        answers.bugs = [claim(added, 'b.js:1 | uses(a)')]
        answers.check = [ruling('yes', added)]
        await review(cwd)
        write({'b.js': 'first()\nuses(a)\n'})
        answers.bugs = ['NONE']
        runs.length = 0
        await review(cwd, {rejected})

        expect(ran('check')[0]?.task).toContain('BREAKS: b.js:2 | uses(a)')
    })

    test('the checker still sees a broken line that is gone', async () => {
        const {cwd, write} = project()
        write({'b.js': 'uses(a)\nnever()\n'})
        answers.bugs = [claim(added, 'b.js:2 | never()')]
        answers.check = [ruling('yes', added)]
        await review(cwd)
        write({'b.js': 'uses(a)\n'})
        answers.bugs = ['NONE']
        runs.length = 0
        await review(cwd, {rejected: [{bug: 'a.js:2', file: 'a.js', quote: 'added()'}]})

        expect(ran('check')[0]?.task).toContain('BREAKS: b.js:2 | never()')
    })

    test('upheld, it stays so when the lines around it change', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'a.js': 'before()\nold()\nadded()\nafter()\n'})
        answers.bugs = [claim('a.js:3 | added()')]
        answers.check = [ruling('yes', added)]

        expect((await review(cwd)).text).toContain('Rejected before: b.js | uses(a)')
    })

    test('keeps to its own line when the same text is added above it', async () => {
        const {cwd, write} = await first()
        answers.check = [ruling('no', added)]
        await review(cwd, {rejected})
        write({'a.js': 'added()\nold()\nadded()\nkept()\n'})
        answers.check = [ruling('yes', added)]
        answers.bugs = [claim('a.js:3 | added()')]

        expect((await review(cwd)).text).toContain('Rejected before: b.js | uses(a)')
        answers.bugs = [claim('a.js:1 | added()')]

        expect((await review(cwd)).text).toContain('BUGS: 1\n1. a.js:1 | added()')
    })

    test('is the deleted line or the new one with its number, as the author names it', async () => {
        const {cwd, write} = repo({'a.js': 'x()\nguard()\n', 'b.js': 'uses(a)\n'})
        write({'a.js': 'x()\nnoguard()\n'})
        const [gone, now] = ['a.js:2 (deleted) | guard()', 'a.js:2 | noguard()']
        answers.bugs = [`${claim(now, now, 'new one')}\n${claim(gone, now, 'old one')}`]
        answers.check = [ruling('yes', now)]
        await review(cwd)
        answers.bugs = ['NONE']

        for (const [bug, words] of [
            ['a.js:2', 'new one'],
            [gone, 'old one']
        ]) {
            runs.length = 0
            entries.length = 1
            await review(cwd, {rejected: [{bug, ...proof}]})
            expect(ran('check').map(run => run.task.includes(words ?? ''))).toEqual([true])
        }
    })

    test('whose line was fixed away is dropped', async () => {
        const {cwd, write} = await first()
        write({'a.js': 'old()\nfixed()\nkept()\n'})
        answers.bugs = ['NONE']

        expect((await review(cwd, {rejected})).text).toBe(
            'Reviewed the uncommitted changes.\n\nBUGS: none'
        )
        expect(ran('check')).toEqual([])
    })

    test('that was never reported, or with a fake quote, fails before any run', async () => {
        const {cwd} = await first()
        const rejecting = (over: object) => review(cwd, {rejected: [{...rejected[0], ...over}]})
        await expect(rejecting({bug: 'a.js:3'})).rejects.toThrow(`${RejectErrors.NoBug}a.js:3`)
        await expect(rejecting({bug: 'that one'})).rejects.toThrow(RejectErrors.NoBug)
        await expect(rejecting({quote: 'no()'})).rejects.toThrow(`${RejectErrors.NoQuote}no()`)
        expect(runs).toEqual([])
    })

    test('is looked up in this tool’s own good results only', async () => {
        const {cwd} = await first()
        const [own] = entries as {message: object}[]
        entries.length = 0
        entries.push(
            {type: 'custom'},
            {type: 'message', message: {role: 'user'}},
            {type: 'message', message: {...own?.message, toolName: 'read'}},
            {type: 'message', message: {...own?.message, isError: true, details: undefined}}
        )

        await expect(review(cwd, {rejected})).rejects.toThrow(RejectErrors.NoBug)
    })
})

describe('the tool', () => {
    test('shows the stage, with the turns of every run added up', async () => {
        const seen: SubagentProgress[] = []
        answers.bugs = [claim(added)]
        answers.check = [ruling('yes', added)]
        const {details} = await review(
            project().cwd,
            {},
            {
                onUpdate: (update: {content: {text: string}[]; details: never}) =>
                    seen.push({
                        type: 'turn',
                        text: update.content[0]?.text ?? '',
                        details: update.details
                    })
            }
        )
        const texts = seen.map(event => (event.type === 'turn' ? event.text : ''))
        expect(texts[0]).toBe('reviewers done: 0/3')
        expect(texts).toContain('reviewers done: 3/3')
        expect(texts).toContain('claims checked: 0/1')
        expect(texts.at(-1)).toBe('claims checked: 1/1')
        expect(details.assistantMessages).toBe(4)
    })

    test.each([
        [undefined, 'uncommitted'],
        [{target: 'branch'}, 'branch'],
        [{since: 'abc'}, 'abc'],
        [{files: ['a', 'b']}, 'a, b'],
        [{since: '', files: [], target: 'branch'}, 'branch']
    ])('the row for %p names what is reviewed', (args, title) => {
        const theme = {fg: (_: string, text: string) => text, bold: (text: string) => text}
        const row = tool.renderCall?.(
            args as never,
            theme as never,
            {state: {}, invalidate: () => undefined} as never
        )
        expect(row?.render(80)[0]).toContain(`${reviewName} - ${title}`)
    })

    test('registers with pi’s exec', async () => {
        const registerTool = mock((_tool: ToolDefinition) => undefined)
        const piExec = mock(exec)
        register({registerTool, exec: piExec} as unknown as ExtensionAPI)
        const registered = registerTool.mock.calls[0]?.[0]
        await registered?.execute('id', {}, undefined, undefined, ctxIn(project().cwd) as never)

        expect(registered?.name).toBe(reviewName)
        expect(piExec).toHaveBeenCalled()
    })
})
