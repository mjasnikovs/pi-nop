import {beforeEach, describe, expect, mock, test} from 'bun:test'
import type {
    ExtensionAPI,
    ExtensionToolContext,
    ToolDefinition
} from '@earendil-works/pi-coding-agent'
import type {TArray, TObject, TString} from 'typebox'

import register, {
    askDescription,
    AskUserErrors,
    askToolName,
    distinctOptions,
    ownAnswer
} from '../../src/ask/ask'

type AskTool = ToolDefinition<TObject<{question: TString; options: TArray<TString>}>>
type Dialog = (title: string, items?: string[] | string, opts?: {signal?: AbortSignal}) => unknown

const registerTool = mock((_tool: AskTool) => undefined)
const pi = {registerTool} as unknown as ExtensionAPI

const scripted = (answers: (string | undefined)[]) =>
    mock((..._args: Parameters<Dialog>) => Promise.resolve(answers.shift()))

let select = scripted([])
let input = scripted([])
const abort = mock(() => undefined)
let hasUI = true

const ctx = (): ExtensionToolContext =>
    ({hasUI, abort, ui: {select, input}}) as unknown as ExtensionToolContext

const tool = (): AskTool => {
    register(pi)
    return registerTool.mock.calls[0][0]
}

const params = {question: 'Which greeting?', options: ['Hello', 'Hi']}
const run = (over: Partial<typeof params> = {}, signal?: AbortSignal) =>
    tool().execute('id', {...params, ...over}, signal, undefined, ctx())

const answered = async (over: Partial<typeof params> = {}): Promise<unknown> =>
    (await run(over)).content
beforeEach(() => {
    registerTool.mockClear()
    abort.mockClear()
    select = scripted(['Hello'])
    input = scripted([])
    hasUI = true
})

describe('ask_user', () => {
    test('registers one sequential tool with the measured description', () => {
        const registered = tool()
        expect(registered.name).toBe(askToolName)
        expect(registered.executionMode).toBe('sequential')
        expect(askDescription).toBe(
            'Ask the user one question. Give 2 to 5 options. The box adds a row where the user '
                + 'types their own answer, so give no option for that. Call once per question. '
                + 'Make each option a complete, actionable answer without placeholders.'
        )
        expect(registered.description).toBe(askDescription)
    })

    test('the model reads these error texts as measured', () => {
        expect<Record<string, string>>({...AskUserErrors}).toEqual({
            NoUser: 'No user can answer here. Decide yourself and say what you chose.',
            Question: 'Ask the user one question.',
            Options: 'Give 2 to 5 options.',
            Closed: 'The user closed the question.'
        })
    })

    test('shows the options and the own answer row, and returns the pick', async () => {
        expect(await answered()).toEqual([{type: 'text', text: 'Answer: Hello'}])
        expect(select.mock.calls[0]?.slice(0, 2)).toEqual([
            'Which greeting?',
            ['Hello', 'Hi', ownAnswer]
        ])
        expect(input).not.toHaveBeenCalled()
        expect(abort).not.toHaveBeenCalled()
    })

    test('the own answer row opens a text box and returns the trimmed text', async () => {
        select = scripted([ownAnswer])
        input = scripted(['  Acme Corp  '])
        expect(await answered()).toEqual([{type: 'text', text: 'Answer: Acme Corp'}])
        expect(input.mock.calls[0]?.slice(0, 2)).toEqual(['Which greeting?', undefined])
    })

    test('empty, blank or closed text goes back to the options', async () => {
        select = scripted([ownAnswer, ownAnswer, ownAnswer, 'Hi'])
        input = scripted(['', '   ', undefined])
        expect(await answered()).toEqual([{type: 'text', text: 'Answer: Hi'}])
        expect(select).toHaveBeenCalledTimes(4)
        expect(abort).not.toHaveBeenCalled()
    })

    test('Esc on the options stops the turn once and closes the question', async () => {
        select = scripted([undefined])
        await expect(run()).rejects.toThrow(AskUserErrors.Closed)
        expect(abort).toHaveBeenCalledTimes(1)
    })

    test('an abort while the options wait closes the question', async () => {
        const stopping = new AbortController()
        select = mock(() => {
            stopping.abort()
            return Promise.resolve(undefined)
        })
        await expect(run({}, stopping.signal)).rejects.toThrow(AskUserErrors.Closed)
    })

    test('an abort while the text box waits does not reopen the options', async () => {
        const stopping = new AbortController()
        select = scripted([ownAnswer])
        input = mock(() => {
            stopping.abort()
            return Promise.resolve(undefined)
        })
        await expect(run({}, stopping.signal)).rejects.toThrow(AskUserErrors.Closed)
        expect(select).toHaveBeenCalledTimes(1)
        expect(abort).not.toHaveBeenCalled()
    })

    test('passes the signal to every dialog, also when the options come back', async () => {
        const signal = new AbortController().signal
        select = scripted([ownAnswer, ownAnswer])
        input = scripted(['', 'Yo'])
        await run({}, signal)
        expect(select.mock.calls.map(call => call[2])).toEqual([{signal}, {signal}])
        expect(input.mock.calls.map(call => call[2])).toEqual([{signal}, {signal}])
    })

    test('with no UI it tells the model to decide and opens nothing', async () => {
        hasUI = false
        await expect(run()).rejects.toThrow(AskUserErrors.NoUser)
        await expect(run({options: ['Only one']})).rejects.toThrow(AskUserErrors.NoUser)
        expect(select).not.toHaveBeenCalled()
    })

    test('refuses a blank question', async () => {
        await expect(run({question: '  '})).rejects.toThrow(AskUserErrors.Question)
        await expect(run({question: '\x1b[31m \x1b[0m'})).rejects.toThrow(AskUserErrors.Question)
    })

    test('needs 2 to 5 distinct options', async () => {
        await expect(run({options: ['Hello', 'Hello ', '']})).rejects.toThrow(AskUserErrors.Options)
        await run({options: ['a', 'b', 'c', 'd', 'e']})
        expect(select.mock.calls[0]?.[1]).toEqual(['a', 'b', 'c', 'd', 'e', ownAnswer])
        await expect(run({options: ['a', 'b', 'c', 'd', 'e', 'f']})).rejects.toThrow(
            AskUserErrors.Options
        )
        expect(select).toHaveBeenCalledTimes(1)
    })

    test('drops an option that repeats the own answer row, in any case, padded or styled', async () => {
        select = scripted(['Hello', 'Hi'])
        await run({
            options: [
                'Hello',
                'TYPE MY OWN ANSWER',
                ' Type my own answer ',
                '\x1b[1mtype my own answer\x1b[0m',
                'Hi'
            ]
        })
        expect(select.mock.calls[0]?.[1]).toEqual(['Hello', 'Hi', ownAnswer])
        await run({options: ['Type my own answer later', 'Hi']})
        expect(select.mock.calls[1]?.[1]).toEqual(['Type my own answer later', 'Hi', ownAnswer])
        await expect(run({options: ['Hello', 'type my own answer']})).rejects.toThrow(
            AskUserErrors.Options
        )
    })

    test('strips terminal sequences from the question and the options', async () => {
        await run({question: '\x1b[31mWhich?\x1b[0m', options: ['\x1b[1mA\x1b[0m', 'B']})
        expect(select.mock.calls[0]?.slice(0, 2)).toEqual(['Which?', ['A', 'B', ownAnswer]])
    })
})

describe('distinctOptions', () => {
    test('trims, strips and drops blanks and repeats', () => {
        expect(distinctOptions([' a ', '', 'b', 'a', '\x1b[31m\x1b[0m'])).toEqual(['a', 'b'])
    })
})
