import {Agent} from '@earendil-works/pi-agent-core'
import {createFauxCore, fauxAssistantMessage, fauxToolCall} from '@earendil-works/pi-ai'
import {describe, expect, mock, test} from 'bun:test'
import {Type} from 'typebox'

import {createSlots} from '../../src/subagent/slots'

type Deferred = {
    promise: Promise<string>
    resolve: (value: string) => void
    reject: (e: Error) => void
}

const deferred = (): Deferred => {
    let resolve: (value: string) => void = () => undefined
    let reject: (e: Error) => void = () => undefined
    const promise = new Promise<string>((res, rej) => {
        resolve = res
        reject = rej
    })
    return {promise, resolve, reject}
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))
describe('slots', () => {
    test('runs at most the cap at once, in order, and frees a slot on resolve or reject', async () => {
        const slots = createSlots()
        slots.setCap(2)
        const jobs = [deferred(), deferred(), deferred()]
        const started: number[] = []
        const onWait = mock(() => undefined)
        const runs = jobs.map((job, index) =>
            slots.run(() => {
                started.push(index)
                return job.promise
            }, onWait)
        )
        expect(started).toEqual([0, 1])
        expect(onWait).toHaveBeenCalledTimes(1)

        jobs[0]?.reject(new Error('boom'))
        await expect(runs[0]).rejects.toThrow('boom')
        expect(started).toEqual([0, 1, 2])

        jobs[1]?.resolve('one')
        jobs[2]?.resolve('two')
        expect(await Promise.all([runs[1], runs[2]])).toEqual(['one', 'two'])
    })

    test('starts everything at once by default', async () => {
        const slots = createSlots()
        const jobs = [deferred(), deferred(), deferred()]
        const started: number[] = []
        const runs = jobs.map((job, index) =>
            slots.run(
                () => {
                    started.push(index)
                    return job.promise
                },
                () => {
                    throw new Error('waited')
                }
            )
        )
        expect(started).toEqual([0, 1, 2])
        for (const job of jobs) job.resolve('ok')
        expect(await Promise.all(runs)).toEqual(['ok', 'ok', 'ok'])
    })

    test('a lower cap holds new starts, and a raised cap drains the queue', async () => {
        const slots = createSlots()
        const jobs = [deferred(), deferred(), deferred()]
        const started: number[] = []
        const run = (index: number) =>
            slots.run(
                () => {
                    started.push(index)
                    return jobs[index]?.promise ?? Promise.reject(new Error('missing'))
                },
                () => undefined
            )
        slots.setCap(2)
        const runs = [run(0), run(1)]
        slots.setCap(1)
        runs.push(run(2))
        expect(started).toEqual([0, 1])

        jobs[0]?.resolve('a')
        await runs[0]
        await settle()
        expect(started).toEqual([0, 1])

        slots.setCap(2)
        expect(started).toEqual([0, 1, 2])

        jobs[1]?.resolve('b')
        jobs[2]?.resolve('c')
        expect(await Promise.all(runs)).toEqual(['a', 'b', 'c'])
    })

    describe('a run started inside a held slot', () => {
        // The slot follows async context, so pi's loop must call tools inside the holder's run.
        test('a tool the pi agent loop calls borrows its slot at cap 1', async () => {
            const faux = createFauxCore({tokensPerSecond: 1000})
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall('nest', {}), fauxToolCall('nest', {})], {
                    stopReason: 'toolUse'
                }),
                fauxAssistantMessage('done')
            ])
            const slots = createSlots()
            slots.setCap(1)
            const nest = {
                name: 'nest',
                label: 'nest',
                description: 'nest',
                parameters: Type.Object({}),
                execute: async () => {
                    await slots.run(
                        () => Promise.resolve('inner'),
                        () => undefined
                    )
                    return {content: [{type: 'text' as const, text: 'ok'}], details: {}}
                }
            }
            const agent = new Agent({
                streamFn: faux.streamSimple,
                getApiKey: () => 'key',
                initialState: {model: faux.getModel(), tools: [nest], systemPrompt: ''}
            })
            await slots.run(
                () => agent.prompt('go'),
                () => undefined
            )

            expect(faux.state.callCount).toBe(2)
        })

        const nested = (cap: number) => {
            const slots = createSlots()
            slots.setCap(cap)
            const order: string[] = []
            const inner = [deferred(), deferred()]
            const outside = deferred()
            const parent = slots.run(async () => {
                order.push('parent')
                const answers = await Promise.all(
                    inner.map((job, index) =>
                        slots.run(
                            () => {
                                order.push(`inner ${String(index)}`)
                                return job.promise
                            },
                            () => order.push(`inner ${String(index)} waits`)
                        )
                    )
                )
                order.push('parent back')
                return answers.join(' ')
            }, noWait)
            const other = slots.run(
                () => {
                    order.push('outside')
                    return outside.promise
                },
                () => order.push('outside waits')
            )
            return {order, inner, outside, parent, other}
        }

        const noWait = () => {
            throw new Error('waited')
        }
        test('borrows the slot at cap 1, ahead of the line, one at a time', async () => {
            const {order, inner, outside, parent, other} = nested(1)
            expect(order).toEqual(['parent', 'inner 0', 'inner 1 waits', 'outside waits'])

            inner[0]?.resolve('a')
            await settle()
            expect(order.at(-1)).toBe('inner 1')

            inner[1]?.resolve('b')
            expect(await parent).toBe('a b')
            expect(order.slice(-2)).toEqual(['inner 1', 'parent back'])

            outside.resolve('c')
            expect(await other).toBe('c')
        })

        test('a run that queued while the holder worked still waits behind its nested run', async () => {
            const slots = createSlots()
            slots.setCap(1)
            const order: string[] = []
            const gate = deferred()
            const inner = deferred()
            const parent = slots.run(async () => {
                await gate.promise
                return slots.run(
                    () => {
                        order.push('inner')
                        return inner.promise
                    },
                    () => order.push('inner waits')
                )
            }, noWait)
            const other = slots.run(
                () => {
                    order.push('outside')
                    return Promise.resolve('c')
                },
                () => order.push('outside waits')
            )
            gate.resolve('go')
            await settle()
            expect(order).toEqual(['outside waits', 'inner'])

            inner.resolve('a')
            expect(await parent).toBe('a')
            expect(await other).toBe('c')
        })

        test('the holder takes its slot back before a run that waited', async () => {
            const {order, inner, outside, other} = nested(1)
            inner[0]?.resolve('a')
            inner[1]?.resolve('b')
            await settle()
            expect(order.indexOf('parent back')).toBeLessThan(order.indexOf('outside'))
            expect(order.at(-1)).toBe('outside')
            outside.resolve('c')
            await other
        })

        test('never runs more than the cap at once', async () => {
            const {order, inner, outside, parent, other} = nested(2)
            expect(order).toEqual(['parent', 'inner 0', 'inner 1', 'outside waits'])
            inner[0]?.resolve('a')
            inner[1]?.resolve('b')
            outside.resolve('c')
            expect(await Promise.all([parent, other])).toEqual(['a b', 'c'])
        })
    })
})
