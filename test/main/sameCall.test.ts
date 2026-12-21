import {describe, expect, test} from 'bun:test'

import {createSameCall} from '../../src/main/sameCall'

const text = (value: string) => [{type: 'text' as const, text: value}]

type Made = {
    name?: string
    input?: Record<string, unknown>
    result?: string
    isError?: boolean
}

const setup = () => {
    const guard = createSameCall()

    const times = (count: number, made: Made = {}) => {
        const {name = 'bash', input = {command: 'git status'}, result = 'clean'} = made
        for (let i = 0; i < count; i += 1)
            guard.returned({
                type: 'tool_result',
                toolCallId: 'id',
                toolName: name,
                input,
                content: text(result),
                isError: made.isError ?? false,
                details: undefined
            })
    }

    const blocked = (name = 'bash', input: Record<string, unknown> = {command: 'git status'}) =>
        guard.blocked(name, input)
    return {times, blocked}
}
describe('createSameCall', () => {
    test('blocks the fourth try of a call that gave the same result three times', () => {
        const {times, blocked} = setup()
        times(2)
        expect(blocked()).toBe(false)
        times(1)
        expect(blocked()).toBe(true)
        expect(blocked()).toBe(true)
    })

    test('the same arguments in another order are the same call', () => {
        const {times, blocked} = setup()
        times(2, {name: 'read', input: {path: 'a', limit: 5}})
        times(1, {name: 'read', input: {limit: 5, path: 'a'}})
        expect(blocked('read', {path: 'a', limit: 5})).toBe(true)
        expect(blocked('read', {path: 'a', limit: 6})).toBe(false)
        expect(blocked('grep', {path: 'a', limit: 5})).toBe(false)
    })

    test('another result starts the count again', () => {
        const {times, blocked} = setup()
        times(2)
        times(2, {result: '1 file changed'})
        expect(blocked()).toBe(false)
        times(1, {result: '1 file changed'})
        expect(blocked()).toBe(true)
    })

    for (const [how, end] of [
        ['worked', ''],
        ['failed', '\n\nCommand exited with code 1'],
        ['timed out', '\n\nCommand timed out after 9 seconds']
    ])
        test(`long output of a command that ${how} is the same when only its file is new`, () => {
            const {times, blocked} = setup()
            const result = (file: string) =>
                `tail\n\n[Showing lines 9-99 of 99. Full output: /tmp/${file}.log]${end}`
            for (const file of ['a', 'b', 'c']) times(1, {result: result(file)})
            expect(blocked()).toBe(true)

            times(1, {result: `new ${result('d')}`})
            expect(blocked()).toBe(false)
        })

    test('other calls in between do not', () => {
        const {times, blocked} = setup()

        for (let i = 0; i < 3; i += 1) {
            times(1)
            times(1, {input: {command: `ls ${String(i)}`}})
        }

        expect(blocked()).toBe(true)
    })

    for (const name of ['edit', 'write', 'subagent-work'])
        test(`a new ${name} lets every other call run again`, () => {
            const {times, blocked} = setup()
            times(3)
            times(1, {name, input: {path: 'a', text: 'b'}})
            expect(blocked()).toBe(false)
        })

    test('a failed edit changed nothing, so the count stays', () => {
        const {times, blocked} = setup()
        times(3)
        times(1, {name: 'edit', input: {path: 'a'}, isError: true})
        expect(blocked()).toBe(true)
    })

    test('an edit made before does not clear the count, even after another edit', () => {
        const {times, blocked} = setup()
        const first = {name: 'edit', input: {path: 'a'}}
        times(1, first)
        times(1, {name: 'edit', input: {path: 'b'}})
        times(3)
        times(1, first)
        expect(blocked()).toBe(true)
        times(1, first)
        expect(blocked('edit', {path: 'a'})).toBe(true)
    })

    test('an edit that failed first and then worked is a new edit', () => {
        const {times, blocked} = setup()
        const edit = {name: 'edit', input: {path: 'a'}}
        times(1, {...edit, result: 'no match', isError: true})
        times(3)
        times(1, edit)
        expect(blocked()).toBe(false)
    })
})
