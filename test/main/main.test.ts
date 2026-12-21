import {afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test'
import {rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'
import {fauxAssistantMessage, fauxThinking, fauxToolCall} from '@earendil-works/pi-ai'

import {agentDir, getAgentDir, useAgentDir} from '../agentDir'

const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({...actual, getAgentDir}))
const {default: main} = await import('../../src/main/main')
const {openSession} = await import('./session')
const configPath = join(agentDir, 'pi-nop.json')
const configure = (config: object): void => writeFileSync(configPath, JSON.stringify(config))
useAgentDir()

type Opened = Awaited<ReturnType<typeof openSession>>
const opened: Opened[] = []

const open = async (
    options?: {ui?: boolean; burst?: boolean},
    extension: (api: ExtensionAPI) => void = main
): Promise<Opened> => {
    const made = await openSession(extension, options)
    opened.push(made)
    return made
}
beforeEach(() => {
    rmSync(configPath, {force: true})
})

afterEach(() => {
    for (const {session, onError} of opened.splice(0)) {
        session.dispose()
        expect(onError).not.toHaveBeenCalled()
    }
})

afterAll(() => {
    mock.restore()
})

const calls = (...made: [string, Record<string, unknown>][]) =>
    fauxAssistantMessage(
        made.map(([name, input]) => fauxToolCall(name, input as never)),
        {stopReason: 'toolUse'}
    )
const status = () => calls(['bash', {command: 'git status'}])
const ls = (path: string) => calls(['bash', {command: `ls ${path}`}])
const done = () => fauxAssistantMessage('done')
const silent = () => fauxAssistantMessage([fauxThinking('I should answer.')])
const nulls = () => calls(['edit', {path: 'a', text: 'null, '.repeat(10_000)}])
const loopThenCall = () =>
    fauxAssistantMessage(
        [
            fauxThinking('Let me look.\nWait, one more thing.\n'.repeat(8)),
            fauxToolCall('read', {path: 'a'})
        ],
        {stopReason: 'toolUse'}
    )
const repeat = <T>(count: number, make: () => T): T[] => Array.from({length: count}, make)
const fromOther = {customType: 'other', content: 'look at it', display: true}
const triggerTurn = {triggerTurn: true}
const runawayLine = expect.stringContaining('Your last message repeated itself') as string
const silentLine = expect.stringContaining('Your last message was empty') as string
const blockedLine = expect.stringContaining('Blocked: this bash call') as string

// Only codemode makes nested calls, so these events are sent by hand.
const fireDirect = () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>()
    main({
        on: (name: string, handler: never) => handlers.set(name, handler)
    } as unknown as ExtensionAPI)
    const fire = (name: string, event: object) => handlers.get(name)?.(event, {})
    fire('message_start', {message: {role: 'user'}})
    return {fire}
}
describe('the same call', () => {
    test('is blocked on the fourth try, and the model goes on', async () => {
        const {session, answer, notify, ran, requests} = await open()
        answer(...repeat(4, status), ls('a'), done())
        await session.prompt('go')

        expect(ran.map(([, {command}]) => command)).toEqual([
            ...repeat(3, () => 'git status'),
            'ls a'
        ])
        expect(requests[4]?.at(-1)).toEqual(blockedLine)
        expect(requests).toHaveLength(6)
        expect(notify).not.toHaveBeenCalled()
    })

    test('ends the turn when two notes did not help, and says so', async () => {
        const {session, answer, notify, ran, left} = await open()
        answer(...repeat(6, status), done())
        await session.prompt('go')

        expect(ran).toHaveLength(3)
        expect(left()).toBe(1)
        expect(notify.mock.calls).toEqual([
            ['No more tool calls this turn: the model keeps making the same bash call.', 'warning']
        ])
    })

    test('in a message with more repeated calls costs one note', async () => {
        const {session, answer, notify, ran} = await open()
        const batch = () =>
            calls(
                ['bash', {command: 'git status'}],
                ['bash', {command: 'git diff'}],
                ['bash', {command: 'git log'}]
            )
        answer(...repeat(5, batch), ls('a'), done())
        await session.prompt('go')

        expect(ran).toHaveLength(10)
        expect(ran.at(-1)?.[1].command).toBe('ls a')
        expect(notify).not.toHaveBeenCalled()
    })

    test('ends the turn even when other calls come with it', async () => {
        const {session, answer, ran, left} = await open()
        const mixed = (path: string) =>
            calls(['bash', {command: `ls ${path}`}], ['bash', {command: 'git status'}])
        answer(...repeat(5, status), mixed('a'), mixed('b'), done())
        await session.prompt('go')

        expect(ran.map(([, {command}]) => command)).toEqual([
            ...repeat(3, () => 'git status'),
            'ls a'
        ])
        expect(session.messages.at(-2)).toMatchObject({
            content: [{text: 'Blocked: this turn is over.'}]
        })
        expect(left()).toBe(1)
    })

    test('runs again after a new edit and after the next message of the user', async () => {
        const {session, answer, ran} = await open()
        answer(...repeat(3, status), calls(['edit', {path: 'a', text: 'b'}]), status(), done())
        await session.prompt('go')
        expect(ran).toHaveLength(5)

        answer(...repeat(3, status), done())
        await session.prompt('and again')
        expect(ran).toHaveLength(8)
    })

    test('a spent turn does not block the next one', async () => {
        configure({restarts: 0})
        const {session, answer, ran, left} = await open()
        answer(...repeat(4, status), done())
        await session.prompt('go')
        expect(left()).toBe(1)

        answer(status(), done())
        await session.prompt('next')
        expect(ran).toHaveLength(4)
        expect(left()).toBe(0)
    })

    test('turns another extension starts each have their own count', async () => {
        const {session, answer, notify, ran} = await open()
        answer(done(), ...repeat(5, () => [status(), done()]).flat())
        await session.prompt('watch it')
        for (let i = 0; i < 5; i += 1) await session.sendCustomMessage(fromOther, triggerTurn)

        expect(ran).toHaveLength(5)
        expect(notify).not.toHaveBeenCalled()
    })

    test('a turn another extension starts is guarded too', async () => {
        const {session, answer, ran} = await open()
        answer(...repeat(4, status), done())
        await session.sendCustomMessage(fromOther, triggerTurn)

        expect(ran).toHaveLength(3)
    })

    test('a message of another extension inside the turn keeps the count', async () => {
        const {session, answer, ran} = await open({}, api => {
            api.on('tool_result', () => api.sendMessage(fromOther, {deliverAs: 'steer'}))
            main(api)
        })
        answer(...repeat(4, status), done())
        await session.prompt('go')

        expect(ran).toHaveLength(3)
    })

    test('a message of the user inside the turn starts the count again', async () => {
        const {session, answer, ran} = await open()
        answer(
            ...repeat(2, status),
            () => {
                void session.steer('check once more')
                return status()
            },
            status(),
            done()
        )
        await session.prompt('go')

        expect(ran).toHaveLength(4)
    })

    test('a run another extension continues can use tools again', async () => {
        configure({restarts: 0})
        let continued = false
        const {session, answer, ran} = await open({}, api => {
            main(api)
            api.on('agent_before_settle', event => {
                if (continued) return undefined
                continued = true
                return {
                    entries: [...event.entries, {type: 'custom_message', ...fromOther}],
                    continue: true
                }
            })
        })
        answer(...repeat(4, status), ls('a'), done())
        await session.prompt('go')

        expect(ran.at(-1)?.[1].command).toBe('ls a')
    })

    test('a message queued behind a spent turn can use tools again', async () => {
        configure({restarts: 0})
        const {session, answer, notify, ran} = await open()
        notify.mockImplementation(
            () => void session.sendCustomMessage(fromOther, {deliverAs: 'steer'})
        )
        answer(...repeat(4, status), ls('a'), done())
        await session.prompt('go')

        expect(ran.at(-1)?.[1].command).toBe('ls a')
    })

    test('a call another tool made is not counted and not blocked', () => {
        const {fire} = fireDirect()
        const own = {toolName: 'read', input: {}, content: [], isError: false}
        const nested = {...own, parentToolCallId: 'p'}
        for (let i = 0; i < 4; i += 1) fire('tool_result', nested)
        expect(fire('tool_call', own)).toBeUndefined()

        for (let i = 0; i < 3; i += 1) fire('tool_result', own)
        expect(fire('tool_call', nested)).toBeUndefined()
        expect(fire('tool_call', own)).toMatchObject({block: true})
    })
})

describe('a shell call', () => {
    test('gets the timeout of the config, unless it has its own', async () => {
        configure({toolCallMinutes: 5})
        const {session, answer, ran} = await open()
        answer(
            calls(
                ['bash', {command: 'a'}],
                ['bash', {command: 'b', timeout: 2}],
                ['powershell', {command: 'a'}],
                ['read', {path: 'c'}]
            ),
            done()
        )
        await session.prompt('go')

        expect(ran.map(([, {timeout}]) => timeout)).toEqual([300, 2, 300, undefined])
    })

    test('made by another tool gets it too', () => {
        const input: {command: string; timeout?: number} = {command: 'a'}
        fireDirect().fire('tool_call', {
            type: 'tool_call',
            toolName: 'bash',
            input,
            parentToolCallId: 'p'
        })
        expect(input).toEqual({command: 'a', timeout: 900})
    })

    test('gets none when the setting is off', async () => {
        configure({toolCallMinutes: 'off'})
        const {session, answer, ran} = await open()
        answer(status(), done())
        await session.prompt('go')

        expect(ran).toEqual([['bash', {command: 'git status'}]])
    })
})

describe('a runaway message', () => {
    test('is stopped and dropped, and the model goes on after a note', async () => {
        const {session, answer, notify, ran, requests} = await open()
        answer(nulls(), done())
        await session.prompt('go')

        expect(ran).toEqual([])
        expect(requests[1]).toEqual(['user: go', runawayLine])
        expect(session.messages.at(-1)).toMatchObject({stopReason: 'stop'})
        expect(notify).not.toHaveBeenCalled()
    })

    test('is not an answer with copies the user asked for', async () => {
        const {session, answer, left} = await open()
        answer(fauxAssistantMessage('Name: ____\nDate: ____\n\n'.repeat(40)))
        await session.prompt('Print 40 blank slips')

        expect(left()).toBe(0)
        expect(session.messages.at(-1)).toMatchObject({stopReason: 'stop'})
        expect(session.messages).toHaveLength(3)
    })

    test('is not an even grid the user asked for', async () => {
        const {session, answer, ran} = await open()
        const map = `${'.'.repeat(60)}\n`.repeat(70)
        answer(calls(['edit', {path: 'map.txt', text: map}]), done())
        await session.prompt('Write an empty 60x70 map')

        expect(ran).toEqual([['edit', {path: 'map.txt', text: map}]])
    })

    test('in the thinking is stopped at the eighth copy of a block', async () => {
        const {session, answer, requests} = await open()
        answer(fauxAssistantMessage([fauxThinking('- one\n- two\n'.repeat(8))]), done())
        await session.prompt('go')

        expect(requests[1]).toEqual(['user: go', runawayLine])
    })

    test('is not the same short thought before each new call', async () => {
        const {session, answer, ran} = await open()
        const step = (_: unknown, index: number) =>
            fauxAssistantMessage(
                [
                    fauxThinking('Let me check.\nOk then.\n'),
                    fauxToolCall('bash', {command: `ls ${String(index)}`})
                ],
                {stopReason: 'toolUse'}
            )
        answer(...Array.from({length: 9}, step), done())
        await session.prompt('go')

        expect(ran).toHaveLength(9)
    })

    test('that was done before the stop is dropped with its tool results', async () => {
        const {session, answer, requests} = await open({burst: true})
        answer(loopThenCall(), done())
        await session.prompt('go')

        expect(requests[1]).toEqual(['user: go', runawayLine])
    })

    test('in the answer or in the thinking is stopped too', async () => {
        const {session, answer, requests} = await open()
        const lines = 'Let me look.\nWait, one more thing.\n'.repeat(1600)
        const round = (index: number) => `Check ${String(index)}.\nYes.\nI will go on.\n`
        const circle = Array.from({length: 400}, (_, index) => round(index)).join('')
        answer(fauxAssistantMessage(lines), fauxAssistantMessage([fauxThinking(circle)]), done())
        await session.prompt('go')

        expect(requests.slice(1)).toEqual([
            ['user: go', runawayLine],
            ['user: go', runawayLine, runawayLine]
        ])
    })

    test('does not start the count of the same call again', async () => {
        const {session, answer, ran} = await open()
        answer(...repeat(3, status), nulls(), status(), done())
        await session.prompt('go')

        expect(ran).toHaveLength(3)
    })

    test('is stopped without a new try when the notes are spent', async () => {
        configure({restarts: 1})
        const {session, answer, notify, requests, left} = await open()
        answer(nulls(), nulls(), done())
        await session.prompt('go')

        expect(requests).toHaveLength(2)
        expect(left()).toBe(1)
        expect(notify.mock.calls).toEqual([
            ['Turn stopped: the model keeps writing the same text over and over.', 'warning']
        ])
    })

    test('is left alone once the user pressed Esc', async () => {
        const {session, answer, notify, left} = await open({burst: true}, api => {
            api.on('message_update', (_event, ctx) => ctx.abort())
            main(api)
        })
        answer(loopThenCall(), done())
        await session.prompt('go')

        expect(left()).toBe(1)
        expect(notify).not.toHaveBeenCalled()
    })

    for (const queue of ['steer', 'followUp'] as const)
        test(`a message queued with ${queue} is answered after the stop`, async () => {
            const {session, answer, requests} = await open({burst: true}, api => {
                api.on('message_update', () => {
                    if (queued) return
                    queued = true
                    void session[queue]('and this')
                })
                main(api)
            })
            let queued = false
            answer(loopThenCall(), done(), done())
            await session.prompt('go')

            expect(requests.at(-1)).toContain('user: and this')
            expect(requests.at(-1)).toContainEqual(runawayLine)
            expect(requests.flat().some(line => line.startsWith('toolResult'))).toBe(false)
        })
})

describe('a silent stop', () => {
    test('gets a note and the model goes on', async () => {
        const {session, answer, notify, requests} = await open()
        answer(silent(), done())
        await session.prompt('go')

        expect(requests).toHaveLength(2)
        expect(requests[1]?.at(-1)).toEqual(silentLine)
        expect(session.messages.find(({role}) => role === 'custom')).toMatchObject({display: true})
        expect(notify).not.toHaveBeenCalled()
    })

    test('that the user stopped gets no note', async () => {
        const {session, answer} = await open({burst: true}, api => {
            api.on('message_update', (_event, ctx) => ctx.abort())
            main(api)
        })
        answer(silent(), done())
        await session.prompt('go')

        expect(session.messages.map(({role}) => role)).not.toContain('custom')
    })

    test('with only blanks for an answer is one too', async () => {
        const {session, answer, requests} = await open()
        answer(fauxAssistantMessage(' \n'), done())
        await session.prompt('go')

        expect(requests[1]?.at(-1)).toEqual(silentLine)
    })

    test('a tool call is an answer, whatever stop reason the server gives', async () => {
        const {session, answer, requests} = await open()
        answer({...ls('a'), stopReason: 'stop'}, done())
        await session.prompt('go')

        expect(requests.flat()).not.toContainEqual(silentLine)
    })

    test('is told to the user when the notes are spent', async () => {
        const {session, answer, notify, left} = await open()
        answer(...repeat(3, silent), done())
        await session.prompt('go')

        expect(left()).toBe(1)
        expect(notify.mock.calls).toEqual([['The model ended its turn with no answer.', 'warning']])
    })

    test('with no ui the reason goes to stderr', async () => {
        configure({restarts: 0})
        const error = spyOn(console, 'error').mockImplementation(() => undefined)
        const {session, answer} = await open({ui: false})
        answer(silent())
        await session.prompt('go')

        expect(error.mock.calls).toEqual([['The model ended its turn with no answer.']])
        error.mockRestore()
    })

    test('a failed, stopped or cut-off message is not one', async () => {
        for (const stopReason of ['error', 'aborted', 'length'] as const) {
            const {session, answer, requests} = await open()
            answer(fauxAssistantMessage([], {stopReason, errorMessage: 'no key'}), done())
            await session.prompt('go')
            expect(requests.flat().some(line => line.includes('SYSTEM NOTE'))).toBe(false)
        }
    })
})

test('a broken config warns once, and again when it breaks anew', async () => {
    const {session, answer, notify} = await open()
    answer(...repeat(5, done))
    const broken = () => writeFileSync(configPath, 'nope')
    broken()
    await session.prompt('one')
    await session.prompt('two')
    expect(notify).toHaveBeenCalledTimes(1)

    configure({})
    await session.prompt('three')
    broken()
    await session.prompt('four')
    expect(notify).toHaveBeenCalledTimes(2)
})

test('the entries of another extension are kept', async () => {
    const {session, answer} = await open({}, api => {
        api.on('turn_end', event => ({
            entries: [...event.entries, {type: 'custom', customType: 'other', data: event.outcome}]
        }))
        main(api)
    })
    answer(silent(), nulls(), done())
    await session.prompt('go')

    const others = session.sessionManager
        .getEntries()
        .filter(entry => entry.type === 'custom' && entry.customType === 'other')
    expect(others).toHaveLength(3)
})

test('switched off, nothing is watched', async () => {
    configure({mainGuards: 'off'})
    const {session, answer, notify, ran, requests} = await open()
    answer(...repeat(8, status), nulls(), silent())
    await session.prompt('go')

    expect(ran).toHaveLength(9)
    expect(ran[0]).toEqual(['bash', {command: 'git status'}])
    expect(requests).toHaveLength(10)
    expect(notify).not.toHaveBeenCalled()
})
