import {describe, expect, mock, test} from 'bun:test'
import {rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent'

import {agentDir, getAgentDir, useAgentDir} from '../agentDir'

const actual = await import('@earendil-works/pi-coding-agent')
await mock.module('@earendil-works/pi-coding-agent', () => ({...actual, getAgentDir}))
const {capShellTimeout, trackWritten} = await import('../../src/subagent/written')
const configPath = join(agentDir, 'pi-nop.json')
useAgentDir()

type Input = {command?: string; path?: string; timeout?: number}

const shell = (config: object | undefined, toolName: string, input: Input): Input => {
    rmSync(configPath, {force: true})
    if (config !== undefined) writeFileSync(configPath, JSON.stringify(config))
    let handler: ((event: unknown) => unknown) | undefined
    capShellTimeout({
        on: (_name: string, listener: (event: unknown) => unknown) => {
            handler = listener
        }
    } as unknown as ExtensionAPI)
    handler?.({type: 'tool_call', toolCallId: 'id', toolName, input})
    return input
}
describe('capShellTimeout', () => {
    test("a worker's shell command gets toolCallMinutes as its timeout", () => {
        expect(shell(undefined, 'bash', {command: 'bun test'}).timeout).toBe(900)
        expect(shell({toolCallMinutes: 5}, 'bash', {command: 'bun test'}).timeout).toBe(300)
    })

    test('a timeout of its own, another tool, or the setting off is left alone', () => {
        expect(shell(undefined, 'bash', {command: 'x', timeout: 2}).timeout).toBe(2)
        expect(shell(undefined, 'read', {path: 'a'}).timeout).toBeUndefined()
        expect(shell({toolCallMinutes: 'off'}, 'bash', {command: 'x'}).timeout).toBeUndefined()
    })
})

describe('trackWritten', () => {
    const tracked = (...events: object[]) => {
        let listener: ((event: unknown) => void) | undefined
        const written = trackWritten({
            subscribe: (next: (event: unknown) => void) => {
                listener = next
            }
        } as unknown as Parameters<typeof trackWritten>[0])
        for (const event of events) listener?.(event)
        return written
    }
    test('with no write it adds no note and leaves the error as it is', () => {
        const written = tracked({
            type: 'tool_execution_start',
            toolName: 'read',
            args: {path: 'a.ts'}
        })
        const error = new Error('Stopped')
        expect(written.paths()).toEqual([])
        expect(written.note()).toBeUndefined()
        expect(written.named(error)).toBe(error)
    })

    test('a write is named in the note and the error', () => {
        const written = tracked({
            type: 'tool_execution_start',
            toolName: 'write',
            args: {path: 'a.ts'}
        })
        expect(written.paths()).toEqual(['a.ts'])
        expect(written.note()).toContain('a.ts')
        expect(String(written.named(new Error('Stopped')))).toContain('Files it wrote: a.ts')
    })
})
