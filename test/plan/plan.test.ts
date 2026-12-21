import {afterEach, beforeEach, describe, expect, mock, test} from 'bun:test'
import {appendFileSync} from 'node:fs'
import {join} from 'node:path'
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
    Theme
} from '@earendil-works/pi-coding-agent'

import type {SendBack, SubagentTask, SubagentUpdate} from '../../src/subagent/subagent'
import {acceptRules, AskErrors, handOverMessage} from '../../src/plan/ask'
import {goalPrompt, sendBackGoal} from '../../src/plan/goal'
import {handedReview, reviewRules, reviewText} from '../../src/plan/review'
import {workHint} from '../../src/subagent/work'
import {layoutNote, stepsRules} from '../../src/plan/steps'
import type {PlanState} from '../../src/plan/plan'
import type {Steps} from '../../src/plan/steps'
import {stamps} from '../../src/plan/track'
import {tempTree} from '../tree'

type Reply = {content: {text: string}[]}
type Tool = {execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<Reply>}
type SessionOptions = {prompt: string; customTools: Tool[]; waitingTools: string[]}

const stepsReply = 'STEPS:\n1. Fix greet.\nFILES:\n- src/greet.js (existing)\nVERIFY:\n- npm test'
const zodFact = {text: 'zod 4 has z.email()', tool: 'subagent-docs'}
const factsReply = stepsReply.replace(
    '\nVERIFY:',
    '\nFACTS:\n- zod 4 has z.email() (subagent-docs)\nVERIFY:'
)
const textOf = (task: SubagentTask): string => (typeof task === 'string' ? task : task())
const prompt = mock(
    (
        task: SubagentTask,
        _signal: unknown,
        onUpdate: SubagentUpdate,
        _sendBack?: SendBack,
        _without?: string[]
    ) => {
        const text = textOf(task).endsWith(stepsRules) ? stepsReply : 'GOAL: Fix the typo.'
        onUpdate?.({type: 'turn', text: 'reading', details: {} as never})
        return Promise.resolve({text, details: {} as never, ran: [] as string[]})
    }
)
const dispose = mock(() => undefined)
const subagentSession = mock((_options: SessionOptions) => ({prompt, dispose}))
type Configured = {
    cwd: string
    prompt: string
    tools: string[]
    model?: {provider: string; id: string}
    thinkingLevel?: string
}
const configuredOptions = mock((): Configured => ({cwd: '/repo', prompt: '', tools: []}))
const realSubagent = await import('../../src/subagent/subagent')
await mock.module('../../src/subagent/subagent', () => ({
    ...realSubagent,
    subagentSession,
    configuredOptions
}))

const plain = (text: string) => text
const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({
    ...actual,
    getSelectListTheme: () => ({
        selectedPrefix: plain,
        selectedText: plain,
        description: plain,
        scrollInfo: plain,
        noMatch: plain
    })
}))

const {
    default: register,
    closeTitle,
    editTitle,
    keepLabel,
    layoutTitle,
    misplacedTitles,
    noGoalLine,
    noStepsLine,
    stopLabel,
    tuiOnly
} = await import('../../src/plan/plan')

type Panel = {
    render(width: number): string[]
    handleInput(data: string): void
    dispose?(): void
}
type Factory = (tui: unknown, theme: Theme, keybindings: unknown, done: () => void) => Panel
type Options = {onHandle: (handle: {setHidden: (hidden: boolean) => void}) => void}
type Command = {handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>}
type Handler = (event: unknown, ctx: ExtensionContext) => unknown

const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text
} as unknown as Theme
const enter = '\r'
const escape = '\x1b'
const width = 60
const handlers = new Map<string, Handler>()
const commands = new Map<string, Command>()
const appendEntry = mock((_type: string, _data: unknown) => undefined)
const sendUserMessage = mock((_text: string, _options?: {deliverAs: string}) => undefined)
// No git unless a test says so.
const noGit = {stdout: '', stderr: '', code: 128, killed: false}
const exec = mock((_command: string, _args: string[], _options?: unknown) => Promise.resolve(noGit))
const pi = {
    exec,
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    appendEntry,
    sendUserMessage
} as unknown as ExtensionAPI

let panel: Panel | undefined
let closed = false
const tui = {requestRender: (): void => undefined, terminal: {rows: 60}}
// Like pi, closing the overlay disposes its component.
const setHidden = mock((_hidden: boolean) => undefined)
const custom = mock((factory: Factory, options: Options) => {
    const component = factory(tui, theme, undefined, () => {
        closed = true
        component.dispose?.()
    })
    panel = component
    options.onHandle({setHidden})
    return Promise.resolve()
})
const select = mock((_title: string, _options: string[]) =>
    Promise.resolve<string | undefined>(stopLabel)
)
// Throws once its script runs out, so an edit that never stops reopening fails the test.
const editor = mock((_title: string, _text?: string): Promise<string | undefined> => {
    throw new Error('no scripted edit')
})
const notify = mock((_text: string, _level: string) => undefined)
const setStatus = mock((_key: string, _text: string | undefined) => undefined)
const entries: {type: string; customType?: string; data?: unknown}[] = []
const cwd = tempTree({'src/greet.js': 'x', 'README.md': 'x'})
const freshCtx = () =>
    ({
        cwd,
        mode: 'tui',
        ui: {custom, editor, notify, select, setStatus, theme},
        sessionManager: {getBranch: () => entries}
    }) as unknown as ExtensionContext & ExtensionCommandContext
let ctx = freshCtx()

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

// The steps check reads the disk, so one settle does not cover it.
const until = async (ready: () => boolean): Promise<void> => {
    while (!ready()) await settle()
}

const untilPlanned = () => until(() => screen().includes('1. Fix greet.'))
const untilSent = () => until(() => sendUserMessage.mock.calls.length > 0)

const type = (text: string) => {
    for (const char of text) panel?.handleInput(char)
}

const screen = () => panel?.render(width).join('\n') ?? ''
const lastEntry = () => appendEntry.mock.calls.at(-1)?.[1]
const down = '\x1b[B'
const none = {file: 'NONE', line: 'NONE'}
const greeting = {question: 'Which greeting?', options: ['Hello', 'Hi'], evidence: none}
const testing = {question: 'Add a test?', options: ['Yes', 'No'], evidence: none}
const turn = {type: 'turn' as const, text: '', details: {} as never}
const done = {text: 'DONE', details: {} as never, ran: []}
const noSteps = {steps: [], files: [], facts: [], verify: []}
const planned = {
    steps: ['Fix greet.'],
    files: [{path: 'src/greet.js', state: 'existing'}],
    facts: [],
    verify: ['npm test']
}
const idleEntry = {
    review: reviewRules,
    accepted: false,
    decisions: [],
    asked: false,
    handed: false,
    changes: [],
    ...noSteps
}
const goalEntry = {
    review: reviewRules,
    request: 'fix',
    goal: 'Fix the typo.',
    decisions: [],
    asked: false,
    handed: false,
    changes: [],
    ...noSteps
}
const tool = (): Tool => subagentSession.mock.calls.at(-1)?.[0].customTools[0] as Tool
const taskOf = (call: number): string => textOf(prompt.mock.calls.at(call)?.[0] ?? '')

const asks = (said: string[], ...questions: unknown[]) =>
    prompt.mockImplementationOnce(async (_task, signal, onUpdate) => {
        for (const question of questions) {
            const reply = await tool().execute('id', question, signal as AbortSignal)
            said.push(reply.content[0]?.text ?? '')
            onUpdate?.(turn)
        }

        return done
    })

const openWithGoal = async () => {
    await commands.get('plan')?.handler('fix', ctx)
    await settle()
}

const pick = (row: number) => {
    for (let i = 0; i < row; i += 1) panel?.handleInput(down)
    panel?.handleInput(enter)
}
beforeEach(() => {
    handlers.clear()
    commands.clear()
    entries.length = 0
    panel = undefined
    closed = false
    const fakes = [prompt, dispose, subagentSession, appendEntry, sendUserMessage, custom, notify]
    configuredOptions.mockClear()
    for (const fn of [...fakes, editor, select, setHidden, setStatus]) fn.mockClear()
    ctx = freshCtx()
    register(pi)
})
// A steps run still checking the disk would save into the next test.
afterEach(() => {
    handlers.get('session_shutdown')?.({}, ctx)

    // Like pi's, a ctx kept past its session throws, so a count still running ends with the test.
    ctx.ui.setStatus = () => {
        throw new Error('stale ctx')
    }
})

describe('/plan', () => {
    test('opens the panel as an overlay', async () => {
        await commands.get('plan')?.handler('', ctx)

        expect(custom).toHaveBeenCalledTimes(1)
        expect(custom.mock.calls[0]?.[1]).toMatchObject({
            overlay: true,
            overlayOptions: {width: '80%'}
        })
        expect(custom.mock.calls[0]?.[1]).not.toHaveProperty('overlayOptions.maxHeight')
        expect(screen()).toContain('PLAN')
    })

    test('outside the TUI it only warns', async () => {
        await commands.get('plan')?.handler('', {...ctx, mode: 'rpc'} as never)

        expect(notify).toHaveBeenCalledWith(tuiOnly, 'warning')
        expect(custom).not.toHaveBeenCalled()
    })

    test('typed text runs the goal subagent and shows the goal', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()

        expect(prompt.mock.calls[0]?.[0]).toBe('Request: fix the greeting')
        expect(subagentSession.mock.calls[0]?.[0].prompt).toBe(goalPrompt)
        expect(screen()).toContain('Fix the typo.')
        expect(lastEntry()).toEqual({
            ...goalEntry,
            request: 'fix the greeting',
            accepted: false
        })
    })

    test('changes go to the same session as only the change line', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        type('add a test too')
        panel?.handleInput(enter)
        await settle()
        type('keep it short')
        panel?.handleInput(enter)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(1)
        expect(prompt.mock.calls.map(call => call[0])).toEqual([
            'Request: fix the greeting',
            'Change asked by the user: add a test too',
            'Change asked by the user: keep it short'
        ])
        expect(dispose).not.toHaveBeenCalled()
    })

    test('close disposes the session and a fresh /plan opens a new one', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        panel?.handleInput(escape)
        await settle()

        expect(closed).toBe(true)
        expect(dispose).toHaveBeenCalledTimes(1)

        await commands.get('plan')?.handler('', ctx)
        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(prompt.mock.calls[1]?.[0]).toBe(
            'Request: fix the greeting\nCurrent goal: Fix the typo.\nChange asked by the user: add a test too'
        )
    })

    test('a failed change disposes the session and the next one starts cold', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(dispose).toHaveBeenCalledTimes(1)
        expect(screen()).toContain('boom')

        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(prompt.mock.calls[2]?.[0]).toContain('Request: fix the greeting')
    })

    test('a failed goal change offers Try again, which sends the same change', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain('Try again')
        // Enter keeps picking Accept: Try again sits below it.
        pick(1)
        await settle()

        expect(taskOf(-1)).toBe(
            'Request: fix the greeting\nCurrent goal: Fix the typo.\nChange asked by the user: add a test too'
        )
        expect(screen()).not.toContain('boom')
        expect(screen()).not.toContain('Try again')
    })

    test('a goal change with no GOAL line offers Try again with the same change', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        prompt.mockResolvedValueOnce({
            text: 'I changed it to use emoji.',
            details: {} as never,
            ran: []
        })
        type('use emoji')
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain(noGoalLine.slice(0, 30))
        pick(1)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(1)
        expect(taskOf(-1)).toBe(
            'Request: fix the greeting\nCurrent goal: Fix the typo.\nChange asked by the user: use emoji'
        )
    })

    test('a new model opens a fresh session that is told request and goal', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        configuredOptions.mockReturnValueOnce({
            cwd: '/repo',
            prompt: '',
            tools: [],
            model: {provider: 'acme', id: 'fast'}
        })
        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(dispose).toHaveBeenCalledTimes(1)
        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(subagentSession.mock.calls[1]?.[0]).toMatchObject({model: {id: 'fast'}})
        expect(taskOf(-1)).toBe(
            'Request: fix the greeting\nCurrent goal: Fix the typo.\nChange asked by the user: add a test too'
        )
    })

    test('a new thinking level alone opens a fresh session too', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        configuredOptions.mockReturnValueOnce({
            cwd: '/repo',
            prompt: '',
            tools: [],
            thinkingLevel: 'high'
        })
        type('add a test too')
        panel?.handleInput(enter)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(subagentSession.mock.calls[1]?.[0]).toMatchObject({thinkingLevel: 'high'})
    })

    test('a change after a reply with no goal resends the shown goal', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        prompt.mockResolvedValueOnce({
            text: 'I changed it to use emoji.',
            details: {} as never,
            ran: []
        })
        type('use emoji')
        panel?.handleInput(enter)
        await settle()
        type('keep it short')
        panel?.handleInput(enter)
        await settle()

        expect(subagentSession).toHaveBeenCalledTimes(1)
        expect(prompt.mock.calls[2]?.[0]).toBe(
            'Request: fix the greeting\nCurrent goal: Fix the typo.\nChange asked by the user: keep it short'
        )
    })

    test('text-less turns show a count that restarts per change', async () => {
        const silent = {type: 'turn' as const, text: '', details: {} as never}
        prompt.mockImplementationOnce((_task, _signal, onUpdate) => {
            onUpdate?.(silent)
            onUpdate?.(silent)
            return Promise.resolve({text: 'GOAL: Fix the typo.', details: {} as never, ran: []})
        })
        await commands.get('plan')?.handler('fix', ctx)
        await settle()

        prompt.mockImplementationOnce((_task, _signal, onUpdate) => {
            onUpdate?.(silent)
            return new Promise(() => undefined)
        })
        type('also rename it')
        panel?.handleInput(enter)

        expect(screen()).toContain('turn 1')
        panel?.handleInput(escape)
        await settle()
    })

    test('queue notices do not count as turns', async () => {
        prompt.mockImplementationOnce((_task, _signal, onUpdate) => {
            onUpdate?.({type: 'queued'})
            onUpdate?.({type: 'started'})
            return new Promise(() => undefined)
        })
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)

        expect(screen()).toContain('starting…')
        expect(screen()).not.toContain('turn')
        panel?.handleInput(escape)
        await settle()
    })

    test('accept clears a stale error', async () => {
        await commands.get('plan')?.handler('fix', ctx)
        await settle()
        prompt.mockResolvedValueOnce({text: 'I did it.', details: {} as never, ran: []})
        type('also rename it')
        panel?.handleInput(enter)
        await settle()
        expect(screen()).toContain(noGoalLine.slice(0, 30))

        panel?.handleInput(enter)

        expect(screen()).not.toContain(noGoalLine.slice(0, 30))
        expect(lastEntry()).toMatchObject({accepted: true})
        expect(taskOf(-1)).toBe(`Request: fix\nCurrent goal: Fix the typo.\n\n${acceptRules}`)
        await untilPlanned()
    })

    test('text after the command starts a new plan over a saved one', async () => {
        entries.push({
            type: 'custom',
            customType: 'plan-mode',
            data: {request: 'old', goal: 'Old goal.', accepted: true}
        })
        handlers.get('session_start')?.({}, ctx)
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()

        expect(prompt.mock.calls[0]?.[0]).toBe('Request: fix the greeting')
        expect(lastEntry()).toEqual({
            ...goalEntry,
            request: 'fix the greeting',
            accepted: false
        })
    })

    test('the spinner repaints the panel while the subagent runs', async () => {
        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        const repainted = new Promise<void>(resolve => (tui.requestRender = resolve))
        screen()

        await repainted
        tui.requestRender = () => undefined
        panel?.handleInput(escape)
        await settle()
    })

    test('the command returns while the panel is open', async () => {
        custom.mockReturnValueOnce(new Promise(() => undefined))
        const returned = commands
            .get('plan')
            ?.handler('', ctx)
            .then(() => true)
        expect(await Promise.race([returned, settle()])).toBe(true)
    })

    test('a panel that fails to open reports it and stops the run', async () => {
        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        custom.mockReturnValueOnce(Promise.reject(new Error('boom')))
        await commands.get('plan')?.handler('fix', ctx)
        await settle()

        expect(notify).toHaveBeenCalledWith('Error: boom', 'error')
        expect(dispose).toHaveBeenCalledTimes(1)
    })

    test('pi shutting down disposes the session', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix the greeting')
        panel?.handleInput(enter)
        await settle()
        handlers.get('session_shutdown')?.({reason: 'quit'}, ctx)

        expect(dispose).toHaveBeenCalledTimes(1)
    })

    test('text after the command is the first request and shows in the panel', async () => {
        let finish: (result: {text: string; details: never}) => void = () => undefined
        prompt.mockImplementationOnce(
            () => new Promise(resolve => (finish = resolve as typeof finish))
        )
        await commands.get('plan')?.handler('fix the greeting', ctx)

        expect(prompt.mock.calls[0]?.[0]).toBe('Request: fix the greeting')
        expect(screen()).toContain('subagent')
        expect(screen()).toContain('fix the greeting')
        expect(screen()).not.toContain('Type what you want done.')

        finish({text: 'GOAL: Fix the typo.', details: {} as never})
        await settle()

        expect(screen()).toContain('Fix the typo.')
        expect(appendEntry).toHaveBeenCalledTimes(1)
    })

    test('a session with no saved plan writes no empty entry before the first goal', async () => {
        handlers.get('session_start')?.({}, ctx)
        await openWithGoal()

        expect(appendEntry).toHaveBeenCalledTimes(1)
        expect(lastEntry()).toMatchObject({goal: 'Fix the typo.'})
    })

    test('the goal turn hands the subagent its GOAL check, the questions turn hands none', async () => {
        await openWithGoal()
        expect(prompt.mock.calls.at(-1)?.[3]).toBe(sendBackGoal)

        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        panel?.handleInput(enter)
        await settle()

        expect(prompt).toHaveBeenCalledTimes(2)
        expect(prompt.mock.calls.at(-1)?.[3]).toBeUndefined()
        panel?.handleInput(escape)
        await settle()
    })

    test('no GOAL line shows an error and keeps the old state', async () => {
        prompt.mockResolvedValueOnce({text: 'I did it.', details: {} as never, ran: []})
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain(noGoalLine.slice(0, 30))
        expect(appendEntry).not.toHaveBeenCalled()
    })

    test('a failed run shows its message', async () => {
        prompt.mockRejectedValueOnce(new Error('No model selected'))
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain('No model selected')
    })

    test('a failed goal run keeps the request, and Try again sends it once more', async () => {
        prompt.mockRejectedValueOnce(new Error('Subagent killed by the guard: loop'))
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()
        expect(screen()).toContain('fix the greeting')
        expect(screen()).toContain('Try again')
        expect(appendEntry).not.toHaveBeenCalled()

        panel?.handleInput(enter)
        await settle()

        expect(prompt).toHaveBeenCalledTimes(2)
        expect(prompt.mock.calls[1]?.[0]).toBe('Request: fix the greeting')
        expect(screen()).not.toContain('killed')
        expect(screen()).toContain('Fix the typo.')
    })

    test('a first request with no GOAL line keeps the request and offers Try again', async () => {
        prompt.mockResolvedValueOnce({text: 'I did it.', details: {} as never, ran: []})
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()

        expect(screen()).toContain('fix the greeting')
        expect(screen()).toContain('Try again')
        panel?.handleInput(enter)
        await settle()

        expect(prompt.mock.calls[1]?.[0]).toBe('Request: fix the greeting')
        expect(screen()).toContain('Fix the typo.')
    })

    test('a second request with no GOAL line replaces the failed first one', async () => {
        prompt.mockRejectedValueOnce(new Error('boom'))
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()
        prompt.mockResolvedValueOnce({text: 'I did it.', details: {} as never, ran: []})
        type('fix it')
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain('fix it')
        expect(screen()).not.toContain('fix the greeting')
        panel?.handleInput(enter)
        await settle()

        expect(prompt.mock.calls[2]?.[0]).toBe('Request: fix it')
    })

    test('a session start while the panel is open drops the failed request', async () => {
        prompt.mockRejectedValueOnce(new Error('boom'))
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()
        handlers.get('session_start')?.({}, ctx)
        await settle()

        expect(screen()).toContain('Type what you want done.')
        expect(screen()).not.toContain('Try again')
    })

    test('a closed panel forgets the failed request', async () => {
        prompt.mockRejectedValueOnce(new Error('boom'))
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()
        panel?.handleInput(escape)
        await settle()
        await commands.get('plan')?.handler('', ctx)

        expect(screen()).toContain('Type what you want done.')
        expect(screen()).not.toContain('Try again')
    })

    test('a new request after a failed goal run replaces it', async () => {
        prompt.mockRejectedValueOnce(new Error('boom'))
        await commands.get('plan')?.handler('fix the greeting', ctx)
        await settle()
        type('fix it')
        panel?.handleInput(enter)
        await settle()

        expect(prompt.mock.calls[1]?.[0]).toBe('Request: fix it')
        expect(lastEntry()).toMatchObject({request: 'fix it', goal: 'Fix the typo.'})
    })

    test('accept then hand over sends the goal to the main context', async () => {
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        await settle()
        prompt.mockResolvedValueOnce(done)
        prompt.mockRejectedValueOnce(new Error('boom'))
        panel?.handleInput(enter)
        await settle()
        expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true})
        expect(screen()).toContain('✓ GOAL')

        pick(1)
        await untilSent()
        expect(closed).toBe(true)
        expect(sendUserMessage).toHaveBeenCalledWith('Fix the typo.', {deliverAs: 'followUp'})
        expect(lastEntry()).toEqual(idleEntry)
    })

    test('accept runs the questions in the same session, with the tool in it from the start', async () => {
        await openWithGoal()
        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        panel?.handleInput(enter)

        expect(subagentSession).toHaveBeenCalledTimes(1)
        expect(subagentSession.mock.calls[0]?.[0]).toMatchObject({
            customTools: [
                {name: 'ask_user'},
                {name: 'subagent'},
                {name: 'subagent-fetch'},
                {name: 'subagent-docs'},
                {name: 'web-search'}
            ],
            waitingTools: ['ask_user']
        })
        expect(taskOf(-1)).toBe(acceptRules)
        expect(screen()).toContain('✓ GOAL')
        expect(screen()).toContain('subagent')
        panel?.handleInput(escape)
        await settle()
    })

    test('a question waits for a row and the answer is saved before the run goes on', async () => {
        const said: string[] = []
        await openWithGoal()
        asks(said, greeting)
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain('Which greeting?')
        expect(screen()).not.toContain('subagent ·')

        panel?.handleInput(enter)
        expect(lastEntry()).toMatchObject({
            decisions: [{question: 'Which greeting?', answer: 'Hello'}],
            asked: false
        })
        await settle()

        expect(said).toEqual(['Answer: Hello'])
        expect(lastEntry()).toMatchObject({asked: true})
        expect(screen()).toContain('✓ Hello')
        expect(screen()).not.toContain('Ask questions')
    })

    test('the questions task is read again on a restart, with the answers given so far', async () => {
        await openWithGoal()
        asks([], greeting)
        panel?.handleInput(enter)
        await settle()
        expect(taskOf(-1)).toBe(acceptRules)

        panel?.handleInput(enter)
        expect(taskOf(-1)).toBe(
            ['Decisions so far:', 'Q1: Which greeting?', 'A1: Hello', '', acceptRules].join('\n')
        )
        await settle()
    })

    test('a second enter on an answered question saves nothing more', async () => {
        await openWithGoal()
        asks([], greeting)
        panel?.handleInput(enter)
        await settle()
        panel?.handleInput(enter)
        panel?.handleInput(enter)
        await settle()

        expect(lastEntry()).toMatchObject({
            decisions: [{question: 'Which greeting?', answer: 'Hello'}]
        })
    })

    test('a question stopped by a guard leaves the screen and cannot be answered', async () => {
        const said: string[] = []
        const guard = new AbortController()
        await openWithGoal()
        prompt.mockImplementationOnce(async () => {
            said.push(await tool().execute('id', greeting, guard.signal).then(String, String))
            return new Promise(() => undefined)
        })
        panel?.handleInput(enter)
        await settle()
        expect(screen()).toContain('Which greeting?')

        guard.abort()
        await settle()
        const saved = appendEntry.mock.calls.length
        panel?.handleInput(enter)

        expect(said).toEqual([`Error: ${AskErrors.Closed}`])
        expect(screen()).not.toContain('Which greeting?')
        expect(screen()).toContain('subagent ·')
        expect(appendEntry).toHaveBeenCalledTimes(saved)
        panel?.handleInput(escape)
        await settle()
    })

    test('the panel fits a short terminal and keeps its rows and input', async () => {
        tui.terminal.rows = 16
        await openWithGoal()
        asks([], {...greeting, options: ['a', 'b', 'c', 'd', 'e']})
        panel?.handleInput(enter)
        await settle()
        const lines = panel?.render(width) ?? []
        tui.terminal.rows = 60

        expect(lines.length).toBeLessThanOrEqual(16)
        expect(lines.join('\n')).toContain('Finish questions')
        expect(lines.join('\n')).toContain('> ')
        expect(lines.at(-1)).toStartWith('╰')
        panel?.handleInput(escape)
        await settle()
    })

    test('typed text answers the question, and the answers go with the goal on hand over', async () => {
        const said: string[] = []
        await openWithGoal()
        asks(said, greeting)
        panel?.handleInput(enter)
        await settle()
        type('Hey there')
        panel?.handleInput(enter)
        await untilPlanned()
        panel?.handleInput(enter)
        await untilSent()

        const decisions = [{question: 'Which greeting?', answer: 'Hey there'}]
        expect(said).toEqual(['Answer: Hey there'])
        expect(sendUserMessage).toHaveBeenCalledWith(
            handOverMessage(
                'Fix the typo.',
                decisions,
                stepsReply,
                [],
                handedReview(reviewRules, undefined)
            ),
            {deliverAs: 'followUp'}
        )
        expect(lastEntry()).toMatchObject({decisions, handed: true})
    })

    test('the tool is refused during the goal turn', async () => {
        const said: string[] = []
        prompt.mockImplementationOnce(async () => {
            said.push(await tool().execute('id', greeting).then(String, String))
            return {text: 'GOAL: Fix the typo.', details: {} as never, ran: []}
        })
        await openWithGoal()

        expect(said).toEqual([`Error: ${AskErrors.NotYet}`])
        expect(screen()).not.toContain('Which greeting?')
    })

    test('a second question in one turn is refused, and allowed in the next', async () => {
        const said: string[] = []
        await openWithGoal()
        prompt.mockImplementationOnce(async (_task, _signal, onUpdate) => {
            const first = tool().execute('a', greeting)
            said.push(await tool().execute('b', testing).then(String, String))
            said.push((await first).content[0]?.text ?? '')
            onUpdate?.(turn)
            said.push((await tool().execute('c', testing)).content[0]?.text ?? '')
            return done
        })
        panel?.handleInput(enter)
        await settle()
        panel?.handleInput(enter)
        await settle()
        expect(screen()).toContain('Add a test?')
        pick(1)
        await settle()

        expect(said).toEqual([`Error: ${AskErrors.OnePerCall}`, 'Answer: Hello', 'Answer: No'])
    })

    test('finish stops the run, closes the session and plans the steps in a fresh one', async () => {
        const said: string[] = []
        await openWithGoal()
        prompt.mockImplementationOnce(async (_task, signal) => {
            said.push(
                await tool()
                    .execute('id', greeting, signal as AbortSignal)
                    .then(String, String)
            )
            throw new Error('Subagent aborted')
        })
        panel?.handleInput(enter)
        await settle()
        pick(2)
        await untilPlanned()

        expect(said).toEqual([`Error: ${AskErrors.Closed}`])
        expect(dispose).toHaveBeenCalledTimes(1)
        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(taskOf(-1)).toBe(`Request: fix\nCurrent goal: Fix the typo.\n\n${stepsRules}`)
        expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true, ...planned})
        expect(screen()).not.toContain('Which greeting?')
        expect(screen()).not.toContain('Subagent aborted')
        expect(screen()).toContain('1. Fix greet.')
    })

    test('change goal drops the answers and the next change starts a fresh session', async () => {
        const said: string[] = []
        await openWithGoal()
        asks(said, greeting, testing)
        panel?.handleInput(enter)
        await settle()
        panel?.handleInput(enter)
        await settle()
        pick(3)
        await settle()

        expect(dispose).toHaveBeenCalledTimes(1)
        expect(lastEntry()).toEqual({...goalEntry, accepted: false})
        expect(screen()).toContain('Accept the goal')
        expect(screen()).not.toContain('✓ Hello')

        type('also rename it')
        panel?.handleInput(enter)
        await settle()
        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(taskOf(-1)).toBe(
            'Request: fix\nCurrent goal: Fix the typo.\nChange asked by the user: also rename it'
        )
    })

    test('a failed questions run keeps the answers, and ask questions restarts cold', async () => {
        await openWithGoal()
        prompt.mockImplementationOnce(async () => {
            await tool().execute('id', greeting)
            throw new Error('Subagent run failed: boom')
        })
        panel?.handleInput(enter)
        await settle()
        panel?.handleInput(enter)
        await settle()

        expect(screen()).toContain('boom')
        expect(dispose).toHaveBeenCalledTimes(1)
        expect(lastEntry()).toMatchObject({accepted: true, asked: false})
        expect(screen()).toContain('✓ Hello')

        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        panel?.handleInput(enter)
        expect(subagentSession).toHaveBeenCalledTimes(2)
        expect(taskOf(-1)).toBe(
            [
                'Request: fix',
                'Current goal: Fix the typo.',
                'Decisions so far:',
                'Q1: Which greeting?',
                'A1: Hello',
                '',
                acceptRules
            ].join('\n')
        )
        panel?.handleInput(escape)
        await settle()
    })

    test('a question asked again gets the saved answer without showing', async () => {
        const said: string[] = []
        const decisions = [{question: 'Which greeting?', answer: 'Hello'}]
        entries.push({
            type: 'custom',
            customType: 'plan-mode',
            data: {...goalEntry, accepted: true, decisions}
        })
        handlers.get('session_start')?.({}, ctx)
        await commands.get('plan')?.handler('', ctx)
        asks(said, {...greeting, question: 'which  greeting?'})
        panel?.handleInput(enter)
        await untilPlanned()

        expect(said).toEqual(['Answer: Hello'])
        expect(lastEntry()).toEqual({
            ...goalEntry,
            accepted: true,
            decisions,
            asked: true,
            ...planned
        })
    })

    test('escape asks first, and keep planning leaves the run alone', async () => {
        let signal: AbortSignal | undefined
        prompt.mockImplementationOnce((_task, given) => {
            signal = given as AbortSignal
            return new Promise(() => undefined)
        })
        select.mockResolvedValueOnce(keepLabel)
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        panel?.handleInput(escape)
        await settle()

        expect(select).toHaveBeenCalledWith(closeTitle, [keepLabel, stopLabel])
        expect(setHidden.mock.calls).toEqual([[true], [false]])
        expect(closed).toBe(false)
        expect(signal?.aborted).toBe(false)
        expect(dispose).not.toHaveBeenCalled()
        select.mockResolvedValueOnce(stopLabel)
        panel?.handleInput(escape)
        await settle()
    })

    test('escape in the dialog keeps the panel open', async () => {
        select.mockResolvedValueOnce(undefined)
        await commands.get('plan')?.handler('', ctx)
        panel?.handleInput(escape)
        await settle()

        expect(select).toHaveBeenCalledTimes(1)
        expect(closed).toBe(false)
    })

    test('the close row closes without asking', async () => {
        await commands.get('plan')?.handler('fix', ctx)
        await settle()
        panel?.handleInput('\x1b[A')
        panel?.handleInput(enter)

        expect(select).not.toHaveBeenCalled()
        expect(closed).toBe(true)
    })

    test('escape closes and aborts a running subagent', async () => {
        let signal: AbortSignal | undefined
        prompt.mockImplementationOnce((_task, given) => {
            signal = given as AbortSignal
            return new Promise(() => undefined)
        })
        await commands.get('plan')?.handler('', ctx)
        type('fix')
        panel?.handleInput(enter)
        panel?.handleInput(escape)
        await settle()

        expect(closed).toBe(true)
        expect(signal?.aborted).toBe(true)
        expect(dispose).toHaveBeenCalledTimes(1)
    })

    describe('steps', () => {
        const withSteps = async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            panel?.handleInput(enter)
            await untilPlanned()
        }
        test('the goal turn runs without research, the steps turn without the ask tool', async () => {
            await withSteps()

            expect(prompt.mock.calls.map(call => call[4])).toEqual([
                ['subagent', 'subagent-fetch', 'subagent-docs', 'web-search'],
                undefined,
                ['ask_user']
            ])
        })

        const saved = (over: object) => {
            entries.push({
                type: 'custom',
                customType: 'plan-mode',
                data: {...goalEntry, accepted: true, asked: true, ...over}
            })
            handlers.get('session_start')?.({}, ctx)
            return commands.get('plan')?.handler('', ctx)
        }

        const check = (): SendBack => prompt.mock.calls.at(-1)?.[3] as SendBack
        test('facts whose tools returned are saved and shown', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockResolvedValueOnce({
                text: factsReply,
                details: {} as never,
                ran: ['subagent-docs']
            })
            panel?.handleInput(enter)
            await untilPlanned()

            expect(lastEntry()).toMatchObject({facts: [zodFact]})
            expect(screen()).toContain('zod 4 has z.email() (subagent-docs)')
        })

        test('a last reply with an unsourced fact keeps its plan and drops the fact', async () => {
            await saved({...planned, facts: [zodFact]})
            prompt.mockResolvedValueOnce({
                text: factsReply.replace(
                    'FACTS:',
                    'FACTS:\n- node 26 is LTS (web-search)\n- x (read)'
                ),
                details: {} as never,
                ran: ['read']
            })
            type('no test')
            panel?.handleInput(enter)
            await until(() => appendEntry.mock.calls.length > 0)

            expect(lastEntry()).toMatchObject({facts: [zodFact]})
        })

        test('a last reply with no test command and a dropped fact is still saved', async () => {
            await saved(planned)
            prompt.mockResolvedValueOnce({
                text: factsReply.replace(/VERIFY:[\s\S]*$/, 'VERIFY:\n- none'),
                details: {} as never,
                ran: []
            })
            type('no test')
            panel?.handleInput(enter)
            await until(() => appendEntry.mock.calls.length > 0)

            expect(lastEntry()).toMatchObject({facts: [], verify: []})
        })

        test('a fresh session may repeat the saved facts with no run of its own', async () => {
            await saved({...planned, facts: [zodFact]})
            prompt.mockImplementationOnce(() => new Promise(() => undefined))
            type('no test')
            panel?.handleInput(enter)
            await until(() => prompt.mock.calls.length === 1)

            expect(await check()(factsReply, [])).toBeUndefined()
            expect(await check()(factsReply.replace('email', 'url'), [])).toContain(
                'No subagent-docs call returned'
            )
        })

        test('the questions run ending starts the steps run in the same session', async () => {
            await withSteps()

            expect(subagentSession).toHaveBeenCalledTimes(1)
            expect(prompt).toHaveBeenCalledTimes(3)
            expect(taskOf(-1)).toBe(stepsRules)
            expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true, ...planned})
            expect(screen()).toContain('✓ Steps   ● Hand over')
            expect(screen()).toContain('src/greet.js (existing)')
            expect(screen()).toContain('VERIFY')
            expect(screen()).toContain('- npm test')
        })

        test('no menu shows between the two runs', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockImplementationOnce(() => new Promise(() => undefined))
            panel?.handleInput(enter)
            await settle()

            expect(screen()).toContain('● Steps')
            expect(screen()).not.toContain('Send to main context')
        })

        test('typed text is a change, sent to the same session with the rules', async () => {
            await withSteps()
            prompt.mockResolvedValueOnce({
                text: 'STEPS:\n1. Fix greet.\n2. Update the README.\nFILES:\n- README.md (existing)\nVERIFY:\nbun test',
                details: {} as never,
                ran: []
            })
            type('also the README')
            panel?.handleInput(enter)
            await until(() => screen().includes('2. Update the README.'))

            expect(subagentSession).toHaveBeenCalledTimes(1)
            expect(taskOf(-1)).toBe(`Change asked by the user: also the README\n\n${stepsRules}`)
            expect(lastEntry()).toMatchObject({
                goal: 'Fix the typo.',
                steps: ['Fix greet.', 'Update the README.'],
                files: [{path: 'README.md', state: 'existing'}],
                verify: ['bun test']
            })
        })

        test('the check handed to the subagent sends back a bad layout and a wrong tag', async () => {
            await withSteps()

            expect(await check()('I did it.', [])).toBe(layoutNote)
            expect(
                await check()('STEPS:\n1. x\nFILES:\n- src/none.js (existing)\nVERIFY:', [])
            ).toContain('src/none.js is marked existing but is not on disk.')
            expect(await check()('STEPS:\n1. x\nFILES:\n- README.md (new)\nVERIFY:', [])).toContain(
                'README.md is marked new but is on disk.'
            )
            expect(await check()('STEPS:\n1. x\nFILES:\n- src/greet.js (existing)', [])).toBe(
                layoutNote
            )
            expect(await check()(stepsReply, [])).toBeUndefined()
        })

        test('a last reply that fails the check is a failed run, and plan steps starts cold', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockResolvedValueOnce({
                text: 'STEPS:\n1. x\nFILES:\n- src/none.js (existing)\nVERIFY:',
                details: {} as never,
                ran: []
            })
            panel?.handleInput(enter)
            await until(() => screen().includes(noStepsLine))

            expect(dispose).toHaveBeenCalledTimes(1)
            expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true})
            expect(screen()).toContain('Plan steps')

            panel?.handleInput(enter)
            await untilPlanned()
            expect(subagentSession).toHaveBeenCalledTimes(2)
            expect(taskOf(-1)).toBe(`Request: fix\nCurrent goal: Fix the typo.\n\n${stepsRules}`)
            expect(screen()).not.toContain(noStepsLine)
        })

        test('a reply with no layout is a failed run too', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockResolvedValueOnce({text: 'I did it.', details: {} as never, ran: []})
            panel?.handleInput(enter)
            await until(() => screen().includes(noStepsLine))

            expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true})
        })

        test('a failed change keeps the saved steps, and the next change tells a fresh session', async () => {
            await withSteps()
            prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
            type('also the README')
            panel?.handleInput(enter)
            await until(() => screen().includes('boom'))

            expect(screen()).toContain('1. Fix greet.')
            expect(lastEntry()).toMatchObject(planned)

            type('no test')
            panel?.handleInput(enter)
            await until(() => !screen().includes('boom'))
            expect(subagentSession).toHaveBeenCalledTimes(2)
            expect(taskOf(-1)).toBe(
                [
                    'Request: fix',
                    'Current goal: Fix the typo.',
                    'Current steps:',
                    stepsReply,
                    'Change asked by the user: no test',
                    '',
                    stepsRules
                ].join('\n')
            )
        })

        test('closing during the check saves no steps', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockImplementationOnce(() => {
                setImmediate(() => handlers.get('session_shutdown')?.({}, ctx))
                return Promise.resolve({text: stepsReply, details: {} as never, ran: []})
            })
            panel?.handleInput(enter)
            await until(() => prompt.mock.calls.length === 3)
            await check()(stepsReply, [])
            await settle()

            expect(lastEntry()).toEqual({...goalEntry, accepted: true, asked: true})
        })

        test('a questions run that ends after the panel closed starts no steps run', async () => {
            await openWithGoal()
            prompt.mockImplementationOnce(() => {
                handlers.get('session_shutdown')?.({}, ctx)
                return Promise.resolve(done)
            })
            panel?.handleInput(enter)
            await settle()

            expect(prompt).toHaveBeenCalledTimes(2)
            expect(lastEntry()).toEqual({...goalEntry, accepted: true})
        })

        test('an ask_user call reaching the extension outside the questions is refused', async () => {
            await openWithGoal()
            prompt.mockResolvedValueOnce(done)
            prompt.mockImplementationOnce(async () => {
                await tool().execute('id', greeting)
                return done
            })
            panel?.handleInput(enter)

            await until(() => screen().includes(AskErrors.NotYet))
        })

        test('a failed steps change offers Try again, which sends the same change', async () => {
            await withSteps()
            prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
            type('also the README')
            panel?.handleInput(enter)
            await until(() => screen().includes('boom'))

            expect(screen()).toContain('Try again')
            pick(1)
            await until(() => !screen().includes('boom'))
            await untilPlanned()

            expect(taskOf(-1)).toContain('Change asked by the user: also the README')
            expect(screen()).not.toContain('Try again')
        })

        test('change goal after a failed steps change drops Try again', async () => {
            await withSteps()
            prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
            type('also the README')
            panel?.handleInput(enter)
            await until(() => screen().includes('boom'))
            expect(screen()).toContain('Try again')

            pick(3)

            expect(screen()).not.toContain('Try again')
        })

        const typedChange = (text: string, count: number) => {
            prompt.mockResolvedValueOnce({text: stepsReply, details: {} as never, ran: []})
            type(text)
            panel?.handleInput(enter)
            return until(() => (lastEntry() as PlanState).changes.length === count)
        }
        test('hand over sends each typed steps change after the steps', async () => {
            await withSteps()
            await typedChange('no README', 1)
            await typedChange('keep the test short', 2)
            panel?.handleInput(enter)
            await untilSent()

            expect(sendUserMessage.mock.calls[0]?.[0]).toBe(
                [
                    'Fix the typo.',
                    stepsReply,
                    workHint,
                    'Change asked by the user: no README\nChange asked by the user: keep the test short',
                    handedReview(reviewRules, undefined)
                ].join('\n\n')
            )
        })

        test('a fresh session after a failed change is told the earlier typed changes', async () => {
            await withSteps()
            await typedChange('no README', 1)
            prompt.mockRejectedValueOnce(new Error('Subagent run failed: boom'))
            type('also docs')
            panel?.handleInput(enter)
            await until(() => screen().includes('boom'))
            await typedChange('no test', 2)

            expect(subagentSession).toHaveBeenCalledTimes(2)
            expect(taskOf(-1)).toBe(
                [
                    'Request: fix',
                    'Current goal: Fix the typo.',
                    'Current steps:',
                    stepsReply,
                    'Change asked by the user: no README',
                    'Change asked by the user: no test',
                    '',
                    stepsRules
                ].join('\n')
            )
        })

        test('the session that took a change is not told it again', async () => {
            await withSteps()
            await typedChange('no README', 1)
            await typedChange('keep the test short', 2)

            expect(subagentSession).toHaveBeenCalledTimes(1)
            expect(taskOf(-1)).toBe(
                `Change asked by the user: keep the test short\n\n${stepsRules}`
            )
        })

        test('change goal drops the typed steps changes', async () => {
            await withSteps()
            await typedChange('no README', 1)
            pick(2)

            expect(lastEntry()).toMatchObject({changes: []})
        })

        test('a saved entry from before the changes hands over without them', async () => {
            const {changes: _changes, ...old} = {...goalEntry, ...planned}
            entries.push({
                type: 'custom',
                customType: 'plan-mode',
                data: {...old, accepted: true, asked: true}
            })
            handlers.get('session_start')?.({}, ctx)
            await commands.get('plan')?.handler('', ctx)
            panel?.handleInput(enter)
            await untilSent()

            expect(sendUserMessage.mock.calls[0]?.[0]).toBe(
                ['Fix the typo.', stepsReply, workHint, handedReview(reviewRules, undefined)].join(
                    '\n\n'
                )
            )
        })

        test('reopening shows the saved steps and takes a change', async () => {
            await saved(planned)

            expect(screen()).toContain('1. Fix greet.')
            expect(screen()).toContain('✓ Steps   ● Hand over')
            expect(screen()).toContain('> ')
        })

        test('an entry saved before the steps step offers plan steps', async () => {
            entries.push({
                type: 'custom',
                customType: 'plan-mode',
                data: {request: 'fix', goal: 'Fix the typo.', accepted: true, asked: true}
            })
            handlers.get('session_start')?.({}, ctx)
            await commands.get('plan')?.handler('', ctx)

            expect(screen()).toContain('● Steps')
            panel?.handleInput(enter)
            await untilPlanned()
            expect(lastEntry()).toMatchObject(planned)
        })

        test('a session that planned the steps gets a later change alone', async () => {
            await saved(noSteps)
            panel?.handleInput(enter)
            await untilPlanned()
            type('no test')
            panel?.handleInput(enter)
            await until(() => prompt.mock.calls.length === 2)

            expect(subagentSession).toHaveBeenCalledTimes(1)
            expect(taskOf(-1)).toBe(`Change asked by the user: no test\n\n${stepsRules}`)
        })

        test('change goal drops the steps', async () => {
            await withSteps()
            pick(2)

            expect(lastEntry()).toEqual({...goalEntry, accepted: false})
            expect(screen()).not.toContain('STEPS')
        })

        describe('edit', () => {
            const edited = [
                'STEPS:',
                '1. Fix greet.',
                '2. Add a test.',
                'FILES:',
                '- src/greet.js (existing)',
                '- test/greet.test.js (new)',
                'VERIFY:',
                '- npm test'
            ].join('\n')
            const withReview = (text: string): string => `${text}\n${reviewText(reviewRules)}`
            const broken = 'STEPS:\nFix greet.\nFILES:\nVERIFY:'
            const shownAgain = () => until(() => setHidden.mock.calls.length === 2)

            const edits = (...texts: (string | undefined)[]) => {
                for (const text of texts) editor.mockResolvedValueOnce(text)
            }
            test('a valid edit is saved, shown, and closes the subagent', async () => {
                await withSteps()
                edits(edited)
                pick(1)
                await shownAgain()

                expect(editor.mock.calls).toEqual([[editTitle, withReview(stepsReply)]])
                expect(setHidden.mock.calls).toEqual([[true], [false]])
                expect(dispose).toHaveBeenCalledTimes(1)
                expect(lastEntry()).toMatchObject({
                    steps: ['Fix greet.', 'Add a test.'],
                    files: [
                        {path: 'src/greet.js', state: 'existing'},
                        {path: 'test/greet.test.js', state: 'new'}
                    ]
                })
                expect(screen()).toContain('2. Add a test.')
            })

            test('esc and steps left as they were keep the session', async () => {
                await withSteps()
                edits(undefined)
                pick(1)
                await shownAgain()
                edits(withReview(stepsReply))
                pick(0)
                await until(() => setHidden.mock.calls.length === 4)

                expect(dispose).not.toHaveBeenCalled()
            })

            test.each([
                [
                    'steps',
                    stepsReply.replace('Fix greet.', 'Fix greet now.'),
                    {steps: ['Fix greet now.']}
                ],
                [
                    'files',
                    stepsReply.replace('src/greet.js', 'README.md'),
                    {files: [{path: 'README.md', state: 'existing'}]}
                ],
                ['commands', `${stepsReply}\n- bun test`, {verify: ['npm test', 'bun test']}],
                ['facts', factsReply, {facts: [zodFact]}]
            ])('an edit of the %s alone is saved', async (_part, text, changed) => {
                await saved(planned)
                edits(withReview(text))
                pick(1)
                await shownAgain()

                expect(lastEntry()).toEqual({
                    ...goalEntry,
                    accepted: true,
                    asked: true,
                    ...planned,
                    ...changed
                })
            })

            test('a change after an edit goes to a fresh session with the edited steps', async () => {
                await withSteps()
                edits(edited)
                pick(1)
                await shownAgain()
                type('no test')
                panel?.handleInput(enter)
                await until(() => prompt.mock.calls.length === 4)

                expect(subagentSession).toHaveBeenCalledTimes(2)
                expect(taskOf(-1)).toContain(`Current steps:\n${edited}\nChange asked by the user`)
            })

            test('a saved edit drops the changes typed before it', async () => {
                await withSteps()
                await typedChange('no README', 1)
                edits(edited)
                pick(1)
                await shownAgain()

                expect(lastEntry()).toMatchObject({changes: []})

                type('no test')
                panel?.handleInput(enter)
                await until(() => prompt.mock.calls.length === 5)

                expect(taskOf(-1)).toContain(
                    `Current steps:\n${edited}\nChange asked by the user: no test`
                )
                expect(taskOf(-1)).not.toContain('no README')
            })

            test('hand over after a saved edit sends no change typed before it', async () => {
                await withSteps()
                await typedChange('no README', 1)
                edits(edited)
                pick(1)
                await shownAgain()
                panel?.handleInput('\x1b[A')
                panel?.handleInput(enter)
                await untilSent()

                expect(sendUserMessage.mock.calls[0]?.[0]).toContain(edited)
                expect(sendUserMessage.mock.calls[0]?.[0]).not.toContain('no README')
            })

            test('esc and an empty text change nothing', async () => {
                await saved(planned)
                edits(undefined)
                pick(1)
                await shownAgain()
                edits('')
                pick(0)
                await until(() => setHidden.mock.calls.length === 4)

                expect(editor).toHaveBeenCalledTimes(2)
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('steps left as they were are not saved, and the disk is not asked', async () => {
                const gone = {...planned, files: [{path: 'gone.js', state: 'existing'}]}
                await saved(gone)
                edits(
                    withReview(
                        'STEPS:\n\n3. Fix greet.\nFILES:\n- gone.js (existing)\nVERIFY:\n- npm test'
                    )
                )
                pick(1)
                await shownAgain()

                expect(editor).toHaveBeenCalledTimes(1)
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('a plan with no command, left as it was, is not refused or saved', async () => {
                await saved({...planned, verify: []})
                editor.mockImplementationOnce((_title, text) => Promise.resolve(text))
                pick(1)
                await shownAgain()

                expect(editor).toHaveBeenCalledTimes(1)
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('a plan with facts, left as it was, is not saved again', async () => {
                await saved({...planned, facts: [zodFact]})
                editor.mockImplementationOnce((_title, text) => Promise.resolve(text))
                pick(1)
                await shownAgain()

                expect(editor.mock.calls[0]?.[1]).toContain(
                    'FACTS:\n- zod 4 has z.email() (subagent-docs)'
                )
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('a saved edit keeps the answers', async () => {
                const decisions = [{question: 'Add a test?', answer: 'Yes'}]
                await saved({...planned, decisions})
                edits(edited)
                pick(1)
                await shownAgain()

                expect(lastEntry()).toMatchObject({decisions, steps: ['Fix greet.', 'Add a test.']})
            })

            test('a broken layout comes back as typed with the reason', async () => {
                await saved(planned)
                edits(broken, edited)
                pick(1)
                await shownAgain()

                expect(editor.mock.calls[1]).toEqual([layoutTitle, broken])
                expect(lastEntry()).toMatchObject({steps: ['Fix greet.', 'Add a test.']})
            })

            test('a wrong tag comes back with the file named', async () => {
                await saved(planned)
                const missing = edited.replace('test/greet.test.js (new)', 'nope.js (existing)')
                const present = edited.replace('test/greet.test.js', 'README.md')
                edits(missing, present, undefined)
                pick(1)
                await shownAgain()

                expect(editor.mock.calls.slice(1)).toEqual([
                    [misplacedTitles.existing('nope.js'), missing],
                    [misplacedTitles.new('README.md'), present]
                ])
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('the same broken text again is still refused', async () => {
                await saved(planned)
                edits(broken, broken, undefined)
                pick(1)
                await shownAgain()

                expect(editor.mock.calls[2]).toEqual([layoutTitle, broken])
                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('the same wrong tag again is refused again, not taken as unchanged', async () => {
                await saved(planned)
                const missing = edited.replace('test/greet.test.js (new)', 'nope.js (existing)')
                edits(missing, missing, undefined)
                pick(1)
                await shownAgain()

                expect(editor.mock.calls[2]).toEqual([misplacedTitles.existing('nope.js'), missing])
            })

            test('a plan replaced while the editor was open is not overwritten', async () => {
                await saved(planned)
                editor.mockImplementationOnce(() => {
                    entries.push({
                        type: 'custom',
                        customType: 'plan-mode',
                        data: {...goalEntry, goal: 'Other.'}
                    })
                    handlers.get('session_start')?.({}, ctx)
                    return Promise.resolve(edited)
                })
                pick(1)
                await shownAgain()

                expect(appendEntry).not.toHaveBeenCalled()
            })

            test('a save that throws after a reload is caught', async () => {
                await saved(planned)
                appendEntry.mockImplementationOnce(() => {
                    throw new Error('stale')
                })
                edits(edited)
                pick(1)
                await shownAgain()

                expect(setHidden.mock.calls).toEqual([[true], [false]])
                expect(screen()).not.toContain('2. Add a test.')
            })
        })

        test('text after the command drops the steps', async () => {
            await saved(planned)
            await commands.get('plan')?.handler('fix the greeting', ctx)
            await settle()

            expect(lastEntry()).toEqual({
                ...goalEntry,
                request: 'fix the greeting',
                accepted: false
            })
        })

        test('hand over sends the steps after the goal and keeps the plan as handed', async () => {
            await withSteps()
            panel?.handleInput(enter)
            await until(() => setStatus.mock.calls.length > 0)

            expect(closed).toBe(true)
            expect(sendUserMessage).toHaveBeenCalledWith(
                ['Fix the typo.', stepsReply, workHint, handedReview(reviewRules, undefined)].join(
                    '\n\n'
                ),
                {deliverAs: 'followUp'}
            )
            expect(lastEntry()).toEqual({
                ...goalEntry,
                accepted: true,
                asked: true,
                handed: true,
                disk: [expect.any(String)],
                ...planned
            })
            expect(setStatus).toHaveBeenLastCalledWith('plan', 'plan: files 0/1')
        })

        test('a new request typed while hand over reads the disk drops the hand over', async () => {
            await withSteps()
            panel?.handleInput(enter)
            await commands.get('plan')?.handler('fix the greeting', ctx)
            await stamps(cwd, planned as Steps)
            await settle()

            expect(sendUserMessage).not.toHaveBeenCalled()
            expect(lastEntry()).toMatchObject({request: 'fix the greeting', handed: false})
        })

        test('a pi that throws after a reload ends the hand over with no crash', async () => {
            await withSteps()
            appendEntry.mockImplementationOnce(() => {
                throw new Error('stale')
            })
            panel?.handleInput(enter)
            await stamps(cwd, planned as Steps)
            await settle()

            expect(closed).toBe(true)
            expect(sendUserMessage).not.toHaveBeenCalled()
            expect(setStatus).not.toHaveBeenCalled()
        })

        test('a context that throws after a reload ends the hand over with no crash', async () => {
            await withSteps()
            appendEntry.mockImplementationOnce(() => {
                throw new Error('stale')
            })
            const readable = Object.getOwnPropertyDescriptor(ctx, 'cwd') ?? {}
            panel?.handleInput(enter)
            Object.defineProperty(ctx, 'cwd', {
                configurable: true,
                get: () => {
                    throw new Error('stale')
                }
            })
            await stamps(cwd, planned as Steps)
            await settle()
            Object.defineProperty(ctx, 'cwd', readable)

            expect(closed).toBe(true)
            expect(sendUserMessage).not.toHaveBeenCalled()
        })

        test('a plan saved before the VERIFY part hands over with none', async () => {
            const {verify: _verify, ...old} = {...goalEntry, ...planned}
            entries.push({
                type: 'custom',
                customType: 'plan-mode',
                data: {...old, accepted: true, asked: true}
            })
            handlers.get('session_start')?.({}, ctx)
            await commands.get('plan')?.handler('', ctx)

            expect(screen()).toContain('src/greet.js (existing)')
            expect(screen()).not.toContain('VERIFY')
            panel?.handleInput(enter)
            await untilSent()

            expect(sendUserMessage).toHaveBeenCalledWith(
                [
                    'Fix the typo.',
                    'STEPS:\n1. Fix greet.\nFILES:\n- src/greet.js (existing)',
                    workHint,
                    handedReview(reviewRules, undefined)
                ].join('\n\n'),
                {deliverAs: 'followUp'}
            )
            expect(lastEntry()).toMatchObject({handed: true, verify: []})
        })
    })

    describe('review', () => {
        const edits = async (change: (text: string) => string) => {
            editor.mockImplementationOnce((_title, text) => Promise.resolve(change(text ?? '')))
            const shown = setHidden.mock.calls.length
            pick(1)
            await until(() => setHidden.mock.calls.length === shown + 2)
            panel?.handleInput('\x1b[A')
        }

        const deleted = (text: string): string => text.slice(0, text.indexOf('\nREVIEW:'))

        const open = async (data: object) => {
            entries.push({type: 'custom', customType: 'plan-mode', data})
            handlers.get('session_start')?.({}, ctx)
            await commands.get('plan')?.handler('', ctx)
        }

        const ready = {...goalEntry, accepted: true, asked: true, ...planned}

        const sent = async () => {
            panel?.handleInput(enter)
            await untilSent()
            return sendUserMessage.mock.calls[0]?.[0] ?? ''
        }
        test('a plan handed before there was a review part shows none', async () => {
            const {review: _review, ...old} = ready
            await open({...old, handed: true})

            expect(panel?.render(80).join('\n')).not.toContain('REVIEW')
        })

        test('the handed part names the commit the work starts from, and it is saved', async () => {
            exec.mockImplementation((_command, args) =>
                Promise.resolve({
                    ...noGit,
                    code: 0,
                    stdout: args.includes('HEAD^{commit}') ? 'abc123\n' : '/repo\n'
                })
            )
            await open(ready)
            const message = await sent()
            exec.mockImplementation(() => Promise.resolve(noGit))

            expect(message).toEndWith(handedReview(reviewRules, 'abc123'))
            expect(message).toContain('since abc123')
            expect(lastEntry()).toMatchObject({start: 'abc123', handed: true})
        })

        test('with no git it names the changed files', async () => {
            await open(ready)

            expect(await sent()).toContain('files, every file you or subagent-work changed')
        })

        test('the panel shows it, and the planner never sees it', async () => {
            await open(ready)

            expect(screen()).toContain('REVIEW')
            type('no test')
            panel?.handleInput(enter)
            await until(() => prompt.mock.calls.length === 1)

            expect(taskOf(-1)).not.toContain('subagent-review')
        })

        test('a plan saved before the part gets it', async () => {
            const {review: _review, ...old} = ready
            await open(old)

            expect(await sent()).toContain('REVIEW:')
        })

        test('deleted in an edit, it is not handed over or shown', async () => {
            await open(ready)
            await edits(deleted)

            expect(lastEntry()).toMatchObject({review: ''})
            expect(screen()).not.toContain('REVIEW')
            expect(await sent()).toBe(`Fix the typo.\n\n${stepsReply}\n\n${workHint}`)
        })

        test('deleted, it stays deleted through a later edit, a typed change and a new goal', async () => {
            await open({...ready, review: ''})
            await edits(text => text.replace('Fix greet.', 'Fix greet now.'))

            expect(lastEntry()).toMatchObject({steps: ['Fix greet now.'], review: ''})
            type('no test')
            panel?.handleInput(enter)
            await until(() => (lastEntry() as PlanState).changes.length === 1)

            expect(lastEntry()).toMatchObject({review: ''})
            pick(2)

            expect(lastEntry()).toMatchObject({steps: [], review: ''})
            type('say hi')
            panel?.handleInput(enter)
            await settle()

            expect(lastEntry()).toMatchObject({goal: 'Fix the typo.', review: ''})
        })

        test('a new request gets it back', async () => {
            await open({...ready, review: ''})
            await commands.get('plan')?.handler('fix', ctx)
            await settle()

            expect(lastEntry()).toMatchObject({review: reviewRules})
        })

        test('changed by the user, it is handed over as they wrote it', async () => {
            await open(ready)
            await edits(text => `${deleted(text)}\nREVIEW:\nReview <what changed> once.`)

            expect(await sent()).toEndWith(
                'REVIEW:\nReview files, every file you or subagent-work changed once.'
            )
        })

        test('a goal with no steps has no plan to review', async () => {
            await open(goalEntry)
            panel?.handleInput(down)

            expect(await sent()).toBe('Fix the typo.')
        })
    })

    describe('tracking', () => {
        const wrote = (...paths: string[]) => ({
            type: 'message',
            message: {
                role: 'assistant',
                content: paths.map(path => ({type: 'toolCall', name: 'edit', arguments: {path}}))
            }
        })
        const handedEntry = {
            type: 'custom',
            customType: 'plan-mode',
            data: {...goalEntry, accepted: true, asked: true, handed: true, ...planned}
        }
        const status = () => setStatus.mock.calls.at(-1)?.[1]

        const written = async (toolName = 'edit', result: object = {}) => {
            const before = setStatus.mock.calls.length
            handlers.get('tool_execution_end')?.({toolName, result}, ctx)
            await until(() => setStatus.mock.calls.length > before)
        }

        const tracked = async (...after: object[]) => {
            entries.push(handedEntry, ...(after as typeof entries))
            handlers.get('session_start')?.({}, ctx)
            await until(() => setStatus.mock.calls.length > 0)
        }
        test('a restored handed plan shows its files in the status', async () => {
            await tracked(wrote('src/greet.js', 'NOTES.md'))

            expect(setStatus).toHaveBeenLastCalledWith('plan', 'plan: files 1/1 · outside 1')
        })

        test('a write from before the hand over does not count', async () => {
            entries.push(wrote('src/greet.js') as never)
            await tracked()

            expect(status()).toBe('plan: files 0/1')
        })

        test('the end of an edit or write call counts the new writes', async () => {
            await tracked()
            entries.push(wrote('src/greet.js') as never)
            await written()

            expect(status()).toBe('plan: files 1/1')
        })

        test('the end of a bash call counts a plan file the command changed', async () => {
            const disk = await stamps(cwd, planned as Steps)
            entries.push({...handedEntry, data: {...handedEntry.data, disk}} as never)
            handlers.get('session_start')?.({}, ctx)
            await until(() => setStatus.mock.calls.length > 0)
            expect(status()).toBe('plan: files 0/1')
            appendFileSync(join(cwd, 'src/greet.js'), 'more')
            await written('bash')

            expect(status()).toBe('plan: files 1/1')
        })

        test('the end of a subagent-work call counts the files it wrote', async () => {
            await tracked()
            // pi saves the result entry only after this event, so none is pushed.
            await written('subagent-work', {details: {written: ['src/greet.js', 'NOTES.md']}})

            expect(status()).toBe('plan: files 1/1 · outside 1')
        })

        const failedWorker = async () => {
            const before = setStatus.mock.calls.length
            const partialResult = {details: {written: ['src/greet.js', 'NOTES.md']}}
            handlers.get('tool_execution_update')?.(
                {toolCallId: 'w1', toolName: 'subagent-work', partialResult},
                ctx
            )
            await until(() => setStatus.mock.calls.length > before)
            // A restart sends an update with no details before the next attempt writes.
            handlers.get('tool_execution_update')?.(
                {toolCallId: 'w1', toolName: 'subagent-work', partialResult: {details: undefined}},
                ctx
            )
            const after = setStatus.mock.calls.length
            handlers.get('tool_execution_end')?.(
                {toolCallId: 'w1', toolName: 'subagent-work', result: {details: {}}},
                ctx
            )
            await until(() => setStatus.mock.calls.length > after)
        }
        test('a subagent-work call that fails still counts the files its progress named', async () => {
            await tracked()
            await failedWorker()

            expect(status()).toBe('plan: files 1/1 · outside 1')
        })

        test('a failed subagent-work call saves its files, so they count after a reload', async () => {
            await tracked()
            await failedWorker()
            const [customType, data] = appendEntry.mock.calls.at(-1) ?? []
            entries.push({type: 'custom', customType, data})
            setStatus.mockClear()
            handlers.get('session_start')?.({}, ctx)
            await until(() => setStatus.mock.calls.length > 0)

            expect(customType).toBe('plan-written')
            expect(status()).toBe('plan: files 1/1 · outside 1')
        })

        test('a subagent-work call that succeeds saves no extra entry', async () => {
            await tracked()
            appendEntry.mockClear()
            const details = {written: ['src/greet.js']}
            handlers.get('tool_execution_update')?.(
                {toolCallId: 'w1', toolName: 'subagent-work', partialResult: {details}},
                ctx
            )
            handlers.get('tool_execution_end')?.(
                {toolCallId: 'w1', toolName: 'subagent-work', result: {details}},
                ctx
            )
            await until(() => status() === 'plan: files 1/1')

            expect(appendEntry).not.toHaveBeenCalled()
        })

        test('two subagent-work calls of one batch both count before either result is saved', async () => {
            await tracked()
            await written('subagent-work', {details: {written: ['NOTES.md']}})
            await written('subagent-work', {details: {written: ['src/greet.js']}})

            expect(status()).toBe('plan: files 1/1 · outside 1')
        })

        test('a session start forgets the ended calls of the session before', async () => {
            await tracked()
            await written('subagent-work', {details: {written: ['NOTES.md']}})
            const before = setStatus.mock.calls.length
            handlers.get('session_start')?.({}, ctx)
            await until(() => setStatus.mock.calls.length > before)

            expect(status()).toBe('plan: files 0/1')
        })

        test('the panel marks steps and files, lists outside files and takes no text', async () => {
            await tracked(wrote('src/greet.js', 'NOTES.md'))
            await commands.get('plan')?.handler('', ctx)
            type('more')

            expect(screen()).toContain('✓ Steps   ✓ Hand over')
            expect(screen()).toContain('· 1. Fix greet.')
            expect(screen()).toContain('✓ src/greet.js (existing)')
            expect(screen()).toContain('OUTSIDE')
            expect(screen()).toContain('NOTES.md')
            expect(screen()).toContain('Stop tracking')
            expect(screen()).not.toContain('Send to main context')
            expect(screen()).not.toContain('> ')
        })

        test('an open panel repaints when a write ends', async () => {
            await tracked()
            await commands.get('plan')?.handler('', ctx)
            expect(screen()).toContain('○ src/greet.js (existing)')
            entries.push(wrote('src/greet.js') as never)
            await written()

            expect(screen()).toContain('✓ src/greet.js (existing)')
        })

        test('a write ending while the panel is open keeps the highlighted row', async () => {
            await tracked()
            await commands.get('plan')?.handler('', ctx)
            panel?.handleInput(down)
            entries.push(wrote('src/greet.js') as never)
            await written()
            panel?.handleInput(enter)

            expect(closed).toBe(true)
            expect(lastEntry()).toBeUndefined()
        })

        test('another tool ending, or a write with no handed plan, counts nothing', async () => {
            handlers.get('tool_execution_end')?.({toolName: 'edit'}, ctx)
            await tracked()
            entries.push(wrote('src/greet.js') as never)
            handlers.get('tool_execution_end')?.({toolName: 'read'}, ctx)
            await settle()
            await settle()

            expect(setStatus).toHaveBeenCalledTimes(1)
            expect(status()).toBe('plan: files 0/1')
        })

        test('Stop tracking saves the idle plan and clears the status', async () => {
            await tracked(wrote('src/greet.js'))
            await commands.get('plan')?.handler('', ctx)
            panel?.handleInput(enter)
            await settle()

            expect(lastEntry()).toEqual(idleEntry)
            expect(setStatus).toHaveBeenLastCalledWith('plan', undefined)
            expect(screen()).toContain('Type what you want done.')
        })

        test('esc closes the handed panel with no question', async () => {
            await tracked()
            await commands.get('plan')?.handler('', ctx)
            panel?.handleInput(escape)

            expect(closed).toBe(true)
            expect(select).not.toHaveBeenCalled()
        })

        test('a tree move to a branch with no handed plan clears the status', async () => {
            await tracked(wrote('src/greet.js'))
            entries.length = 0
            handlers.get('session_tree')?.({}, ctx)
            await settle()

            expect(setStatus).toHaveBeenLastCalledWith('plan', undefined)
        })

        test('text after the command ends the tracking', async () => {
            await tracked(wrote('src/greet.js'))
            await commands.get('plan')?.handler('fix the greeting', ctx)
            await settle()

            expect(setStatus).toHaveBeenLastCalledWith('plan', undefined)
            expect(lastEntry()).toMatchObject({request: 'fix the greeting', handed: false})
        })

        test('a slower older count does not replace a newer one', async () => {
            await tracked()
            entries.push(wrote('src/greet.js') as never)
            handlers.get('session_start')?.({}, ctx)
            entries.length = 0
            handlers.get('session_tree')?.({}, ctx)
            await settle()
            await settle()

            expect(setStatus).toHaveBeenLastCalledWith('plan', undefined)
        })

        test('a context that went stale while counting is dropped without an error', async () => {
            await tracked()
            setStatus.mockImplementationOnce(() => {
                throw new Error('stale')
            })

            expect(await written()).toBeUndefined()
        })

        test('a plan handed over with no steps is not tracked', async () => {
            await openWithGoal()
            pick(1)
            await settle()

            expect(lastEntry()).toEqual(idleEntry)
            expect(setStatus).toHaveBeenLastCalledWith('plan', undefined)
        })
    })

    test('reopening shows the saved goal', async () => {
        entries.push({
            type: 'custom',
            customType: 'plan-mode',
            data: {request: 'fix', goal: 'Fix the typo.', accepted: true}
        })
        handlers.get('session_start')?.({}, ctx)
        await commands.get('plan')?.handler('', ctx)

        expect(screen()).toContain('✓ GOAL')
        expect(screen()).toContain('Fix the typo.')
        expect(screen()).toContain('Ask questions')
    })
})
