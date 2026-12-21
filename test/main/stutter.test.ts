import {describe, expect, mock, test} from 'bun:test'
import type {AgentSessionEvent} from '@earendil-works/pi-coding-agent'
import {DEFAULT_MAX_BYTES} from '@earendil-works/pi-coding-agent'

import {createStutter} from '../../src/main/stutter'

const update = (type: string, delta?: string): AgentSessionEvent =>
    ({type: 'message_update', assistantMessageEvent: {type, delta}}) as unknown as AgentSessionEvent

const setup = () => {
    const onTrip = mock(() => undefined)
    const guard = createStutter(onTrip)
    const write = (text: string) => guard.onEvent(update('toolcall_delta', text))
    return {guard, onTrip, write}
}
describe('createStutter', () => {
    test('trips once one chunk fills as much as pi shows of one tool result', () => {
        const {onTrip, write} = setup()
        write('{"path":"a.json","content":"[')
        write('null, '.repeat(Math.floor(DEFAULT_MAX_BYTES / 6)))
        expect(onTrip).not.toHaveBeenCalled()

        write('null, ')
        expect(onTrip).toHaveBeenCalledTimes(1)
    })

    test('a chunk of one to 64 characters counts, a longer one does not', () => {
        const chunk = (size: number) =>
            Array.from({length: size}, (_, index) => String.fromCharCode(33 + index)).join('')
        const trips = [1, 64, 65].map(size => {
            const {onTrip, write} = setup()
            write(chunk(size).repeat(Math.ceil(DEFAULT_MAX_BYTES / size)))
            return onTrip.mock.calls.length
        })
        expect(trips).toEqual([1, 1, 0])
    })

    test('one other character in between is not a loop', () => {
        const {onTrip, write} = setup()
        const half = '0,'.repeat(DEFAULT_MAX_BYTES / 4)
        write(`${half}x${half.slice(1)}`)
        expect(onTrip).not.toHaveBeenCalled()
    })

    for (const type of ['toolcall_start', 'text_start'])
        test(`${type} starts clean`, () => {
            const {guard, onTrip, write} = setup()
            write('0'.repeat(DEFAULT_MAX_BYTES - 1))
            guard.onEvent(update(type))
            write('0'.repeat(DEFAULT_MAX_BYTES - 1))
            expect(onTrip).not.toHaveBeenCalled()
        })

    test('the answer is watched, the thinking is not', () => {
        const {guard, onTrip} = setup()
        guard.onEvent(update('thinking_delta', '0'.repeat(DEFAULT_MAX_BYTES)))
        guard.onEvent({type: 'turn_start'})
        expect(onTrip).not.toHaveBeenCalled()

        guard.onEvent(update('text_delta', '0'.repeat(DEFAULT_MAX_BYTES)))
        expect(onTrip).toHaveBeenCalledTimes(1)
        guard.dispose()
    })
})
